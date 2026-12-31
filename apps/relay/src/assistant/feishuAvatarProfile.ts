/**
 * Feishu chat/sender profile resolution & HMAC-keyed safe avatar proxy for Social Phone.
 *
 * Security invariants:
 * - Proxy ONLY serves opaque keys registered by the Relay from strictly allowlisted
 *   Feishu/Lark HTTPS CDN hosts (never accepts arbitrary client URLs -> zero SSRF/open-proxy).
 * - Validates image MIME types (`image/png|jpeg|webp|gif`), byte cap (512 KiB), and timeout.
 * - Uses single-flight bounded LRU caches so inbound message turns never stall or storm Feishu APIs.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { FeishuApiClient } from "./feishuBridge.ts";

export const SOCIAL_PHONE_AVATAR_PATH_PREFIX = "/v1/assistant/social-phone/avatar/";
const AVATAR_KEY_RE = /^[0-9a-f]{32}$/;
const MAX_REGISTERED_AVATARS = 2048;
const MAX_CACHED_AVATAR_BYTES = 512 * 1024;
const MAX_CACHED_AVATARS = 256;
const AVATAR_CACHE_TTL_MS = 30 * 60_000;
const AVATAR_FETCH_TIMEOUT_MS = 5_000;
const PROFILE_CACHE_MAX = 512;
const PROFILE_CACHE_TTL_MS = 10 * 60_000;
const PROFILE_NEGATIVE_TTL_MS = 2 * 60_000;
const PROFILE_FETCH_TIMEOUT_MS = 3_500;
const CHAT_MEMBERS_PAGE_SIZE = 100;

const ALLOWED_FEISHU_AVATAR_HOST_SUFFIXES = [
  "feishucdn.com",
  "larksuitecdn.com",
  "feishu.cn",
  "larksuite.com",
  "byteimg.com",
  "bytedance.com",
] as const;

const ALLOWED_IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)(?:;.*)?$/i;

export interface FeishuResolvedChatProfile {
  name?: string;
  avatarUrl?: string;
}

export interface FeishuResolvedSenderProfile {
  name?: string;
  avatarUrl?: string;
}

/** Returns true iff `rawUrl` is an HTTPS URL on an allowlisted Feishu/Lark image CDN host. */
export function isAllowlistedFeishuAvatarUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
    if (parsed.port !== "" && parsed.port !== "443") return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    return ALLOWED_FEISHU_AVATAR_HOST_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    );
  } catch {
    return false;
  }
}

/** Validates an avatar URL before persisting/serving; strips unsafe schemes (`javascript:`, etc.). */
export function sanitizeAvatarUrl(rawUrl: string | undefined): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024) return undefined;
  if (trimmed.startsWith(SOCIAL_PHONE_AVATAR_PATH_PREFIX)) return trimmed;
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password) {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

interface CachedAvatarImage {
  bytes: Buffer;
  contentType: string;
  expiresAt: number;
}

/**
 * Relay-side allowlisted avatar proxy cache:
 * - Maps allowlisted Feishu/Lark CDN URLs to opaque process-keyed paths
 *   (`/v1/assistant/social-phone/avatar/<32-hex>`).
 * - Leaves non-CDN URLs (e.g. local/test fixtures) intact so offline tests stay deterministic.
 */
export class SocialPhoneAvatarProxy {
  private readonly secretKey: Buffer;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly urlByKey = new Map<string, string>();
  private readonly imageCache = new Map<string, CachedAvatarImage>();
  private readonly inflight = new Map<string, Promise<{ bytes: Buffer; contentType: string } | null>>();

  constructor(opts: { fetchImpl?: typeof fetch; now?: () => number; secretKey?: Buffer } = {}) {
    this.secretKey = opts.secretKey ?? randomBytes(32);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  /** Registers an allowlisted remote avatar URL and returns its safe relative proxy URL. */
  toClientUrl(rawUrl: string | undefined): string | undefined {
    const clean = sanitizeAvatarUrl(rawUrl);
    if (!clean) return undefined;
    if (clean.startsWith(SOCIAL_PHONE_AVATAR_PATH_PREFIX)) return clean;
    if (!isAllowlistedFeishuAvatarUrl(clean)) return clean;
    const key = createHmac("sha256", this.secretKey).update(clean).digest("hex").slice(0, 32);
    if (this.urlByKey.has(key)) {
      this.urlByKey.delete(key);
    }
    this.urlByKey.set(key, clean);
    while (this.urlByKey.size > MAX_REGISTERED_AVATARS) {
      const oldest = this.urlByKey.keys().next().value;
      if (!oldest) break;
      this.urlByKey.delete(oldest);
    }
    return `${SOCIAL_PHONE_AVATAR_PATH_PREFIX}${key}`;
  }

  /** Fetches (or returns cached) bytes for a previously registered opaque avatar key. */
  async readByKey(rawKey: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    const key = rawKey.trim().toLowerCase();
    if (!AVATAR_KEY_RE.test(key)) return null;
    const targetUrl = this.urlByKey.get(key);
    if (!targetUrl || !isAllowlistedFeishuAvatarUrl(targetUrl)) return null;

    const now = this.now();
    const cached = this.imageCache.get(key);
    if (cached && cached.expiresAt > now) {
      this.imageCache.delete(key);
      this.imageCache.set(key, cached);
      return { bytes: cached.bytes, contentType: cached.contentType };
    }
    if (cached) this.imageCache.delete(key);

    const pending = this.inflight.get(key);
    if (pending) return pending;

    const task = this.fetchImage(key, targetUrl).finally(() => {
      if (this.inflight.get(key) === task) this.inflight.delete(key);
    });
    this.inflight.set(key, task);
    return task;
  }

  private async fetchImage(key: string, url: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    try {
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers: { accept: "image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5" },
        redirect: "error",
        signal: AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS),
      });
      if (!res.ok || res.redirected || (res.status >= 300 && res.status < 400)) return null;
      const rawType = (res.headers.get("content-type") ?? "").trim();
      if (!ALLOWED_IMAGE_MIME_RE.test(rawType)) return null;
      const contentType = rawType.split(";")[0]!.trim().toLowerCase().replace("image/jpg", "image/jpeg");
      const contentLength = Number(res.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > MAX_CACHED_AVATAR_BYTES) return null;
      const buf = await readBoundedBody(res, MAX_CACHED_AVATAR_BYTES);
      if (!buf || buf.byteLength === 0 || buf.byteLength > MAX_CACHED_AVATAR_BYTES) return null;
      this.imageCache.set(key, { bytes: buf, contentType, expiresAt: this.now() + AVATAR_CACHE_TTL_MS });
      while (this.imageCache.size > MAX_CACHED_AVATARS) {
        const oldest = this.imageCache.keys().next().value;
        if (!oldest) break;
        this.imageCache.delete(oldest);
      }
      return { bytes: buf, contentType };
    } catch {
      return null;
    }
  }
}

async function readBoundedBody(res: Response, maxBytes: number): Promise<Buffer | null> {
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.byteLength <= maxBytes ? buf : null;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, total);
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}

interface CacheBox<T> {
  value: T;
  expiresAt: number;
}

function setBounded<T>(map: Map<string, CacheBox<T>>, key: string, value: T, expiresAt: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, { value, expiresAt });
  while (map.size > PROFILE_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}

function pickUserAvatar(avatar: unknown): string | undefined {
  if (!avatar || typeof avatar !== "object") return undefined;
  const rec = avatar as { avatar_240?: unknown; avatar_72?: unknown; avatar_640?: unknown; avatar_origin?: unknown };
  for (const cand of [rec.avatar_240, rec.avatar_72, rec.avatar_640, rec.avatar_origin]) {
    if (typeof cand === "string" && cand.trim()) {
      const clean = sanitizeAvatarUrl(cand);
      if (clean) return clean;
    }
  }
  return undefined;
}

/**
 * Best-effort, bounded, single-flight Feishu profile resolver for group names, group avatars,
 * and sender display names/avatars. Never throws and never delays inbound handling when unavailable.
 */
export class FeishuProfileResolver {
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly chatCache = new Map<string, CacheBox<FeishuResolvedChatProfile>>();
  private readonly senderCache = new Map<string, CacheBox<FeishuResolvedSenderProfile>>();
  private readonly memberNamesCache = new Map<string, CacheBox<Map<string, string>>>();
  private readonly chatInflight = new Map<string, Promise<FeishuResolvedChatProfile>>();
  private readonly senderInflight = new Map<string, Promise<FeishuResolvedSenderProfile>>();

  constructor(opts: { now?: () => number; fetchImpl?: typeof fetch } = {}) {
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async resolveChatProfile(connectorId: string, api: FeishuApiClient | null | undefined, chatId: string): Promise<FeishuResolvedChatProfile> {
    const cid = chatId.trim();
    if (!api || !cid || typeof api.getChatInfo !== "function") return {};
    const key = `${connectorId}:${cid}`;
    const cached = this.chatCache.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.value;
    const inflight = this.chatInflight.get(key);
    if (inflight) return inflight;

    const req = (async (): Promise<FeishuResolvedChatProfile> => {
      try {
        const info = await Promise.race([
          api.getChatInfo(cid),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), PROFILE_FETCH_TIMEOUT_MS).unref?.()),
        ]);
        const name = typeof info?.name === "string" && info.name.trim() ? info.name.trim().slice(0, 96) : undefined;
        const avatarUrl = sanitizeAvatarUrl(info?.avatarUrl);
        const value: FeishuResolvedChatProfile = {
          ...(name ? { name } : {}),
          ...(avatarUrl ? { avatarUrl } : {}),
        };
        setBounded(this.chatCache, key, value, this.now() + (name || avatarUrl ? PROFILE_CACHE_TTL_MS : PROFILE_NEGATIVE_TTL_MS));
        return value;
      } catch {
        setBounded(this.chatCache, key, {}, this.now() + PROFILE_NEGATIVE_TTL_MS);
        return {};
      }
    })().finally(() => {
      if (this.chatInflight.get(key) === req) this.chatInflight.delete(key);
    });
    this.chatInflight.set(key, req);
    return req;
  }

  async resolveSenderProfile(opts: {
    connectorId: string;
    api: FeishuApiClient | null | undefined;
    openId: string;
    chatId?: string;
    userAccessToken?: string;
  }): Promise<FeishuResolvedSenderProfile> {
    const oid = opts.openId.trim();
    if (!opts.api || !oid) return {};
    const key = `${opts.connectorId}:${oid}`;
    const cached = this.senderCache.get(key);
    if (cached && cached.expiresAt > this.now()) {
      if (cached.value.name || !opts.chatId) return cached.value;
    }
    const inflight = this.senderInflight.get(key);
    if (inflight) return inflight;

    const req = (async (): Promise<FeishuResolvedSenderProfile> => {
      let name: string | undefined;
      let avatarUrl: string | undefined;
      const baseUrl = typeof opts.api?.baseUrl === "string" && opts.api.baseUrl ? opts.api.baseUrl : "";

      const probeContact = async (bearer: string) => {
        if (!baseUrl || !bearer) return;
        const res = await this.fetchImpl(
          `${baseUrl}/open-apis/contact/v3/users/${encodeURIComponent(oid)}?user_id_type=open_id`,
          {
            method: "GET",
            headers: { authorization: `Bearer ${bearer}`, accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(PROFILE_FETCH_TIMEOUT_MS),
          },
        );
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as {
          code?: number;
          data?: { user?: { name?: unknown; en_name?: unknown; nickname?: unknown; avatar?: unknown } };
        } | null;
        if (!json || json.code !== 0) return;
        const u = json.data?.user;
        if (!name) {
          for (const cand of [u?.name, u?.nickname, u?.en_name]) {
            if (typeof cand === "string" && cand.trim()) {
              name = cand.trim().slice(0, 64);
              break;
            }
          }
        }
        if (!avatarUrl) avatarUrl = pickUserAvatar(u?.avatar);
      };

      try {
        if (typeof opts.api?.getTenantAccessToken === "function" && baseUrl) {
          const tenantTok = await opts.api.getTenantAccessToken().catch(() => "");
          if (tenantTok) await probeContact(tenantTok).catch(() => {});
        }
        if ((!avatarUrl || !name) && opts.userAccessToken) {
          await probeContact(opts.userAccessToken).catch(() => {});
        }
        if (!name && opts.chatId && typeof opts.api?.getTenantAccessToken === "function" && baseUrl) {
          const members = await this.resolveChatMembers(opts.connectorId, opts.api, opts.chatId);
          const found = members.get(oid);
          if (found) name = found;
        }
      } catch {
        // Best-effort profile enrichment only.
      }
      const value: FeishuResolvedSenderProfile = {
        ...(name ? { name } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
      };
      setBounded(this.senderCache, key, value, this.now() + (name || avatarUrl ? PROFILE_CACHE_TTL_MS : PROFILE_NEGATIVE_TTL_MS));
      return value;
    })().finally(() => {
      if (this.senderInflight.get(key) === req) this.senderInflight.delete(key);
    });
    this.senderInflight.set(key, req);
    return req;
  }

  private async resolveChatMembers(connectorId: string, api: FeishuApiClient, chatId: string): Promise<Map<string, string>> {
    const cid = chatId.trim();
    const key = `${connectorId}:${cid}`;
    const cached = this.memberNamesCache.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.value;
    const map = new Map<string, string>();
    try {
      const token = await api.getTenantAccessToken().catch(() => "");
      if (!token || !api.baseUrl) return map;
      const res = await this.fetchImpl(
        `${api.baseUrl}/open-apis/im/v1/chats/${encodeURIComponent(cid)}/members?member_id_type=open_id&page_size=${CHAT_MEMBERS_PAGE_SIZE}`,
        {
          method: "GET",
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(PROFILE_FETCH_TIMEOUT_MS),
        },
      );
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as {
          code?: number;
          data?: { items?: Array<{ member_id?: unknown; name?: unknown }> };
        } | null;
        if (json?.code === 0 && Array.isArray(json.data?.items)) {
          for (const item of json.data.items) {
            const id = typeof item?.member_id === "string" ? item.member_id.trim() : "";
            const nm = typeof item?.name === "string" ? item.name.trim() : "";
            if (id && nm) map.set(id, nm.slice(0, 64));
          }
        }
      }
    } catch {
      // Best-effort member roster lookup.
    }
    setBounded(this.memberNamesCache, key, map, this.now() + (map.size > 0 ? PROFILE_CACHE_TTL_MS : PROFILE_NEGATIVE_TTL_MS));
    return map;
  }
}
