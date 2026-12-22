/**
 * Zero-Knowledge Cross-Relay Federation Transport, SSRF Guard, Rate Limiter & S2S Auth.
 *
 * Enforces:
 * - Strict HTTPS-only target Relay validation in production (loopback HTTP allowed ONLY via
 *   explicit test flag `allowLoopbackForTest: true`)
 * - Full IP literal + DNS (`dns.lookup({ all: true })`) SSRF defense reusing `isBlockedIp`
 * - `redirect: "error"` to defeat HTTP 30x redirect-based SSRF bypasses
 * - Ed25519 S2S request signing/verification with bounded clock skew & single-use nonce replay defense
 * - Recursive zero-knowledge guard rejecting any `TEA_FORBIDDEN_PLAINTEXT_FIELDS`
 * - Per-IP sliding-window rate limiting and bounded-concurrency async fan-out
 */
import dns from "node:dns/promises";
import net from "node:net";
import {
  TEA_FEDERATION_FANOUT_CONCURRENCY,
  TEA_FEDERATION_HEADERS,
  TEA_FEDERATION_HTTP_TIMEOUT_MS,
  TEA_FEDERATION_MAX_BODY_BYTES,
  TEA_FEDERATION_MAX_CLOCK_SKEW_MS,
  TEA_FEDERATION_RATE_LIMIT_MAX_ENTRIES,
  TEA_FEDERATION_RATE_LIMIT_MAX_REQUESTS,
  TEA_FEDERATION_RATE_LIMIT_WINDOW_MS,
  TEA_FORBIDDEN_PLAINTEXT_FIELDS,
  generateTeaFederationNonce,
  isSameTeaRelayBaseUrl,
  normalizeTeaRelayBaseUrl,
  signTeaFederationRequest,
  verifyTeaFederationRequest,
} from "@herdr-pocket/protocol";
import { isBlockedIp, type LookupFn } from "./assistant/plugins.ts";
import { TeaHttpError } from "./teaStore.ts";

const defaultLookup: LookupFn = (host) => dns.lookup(host, { all: true });

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".arpa"] as const;

const UNREACHABLE_LOCAL_INVITE_MSG =
  "该邀请链接指向对方本机或内网地址，无法跨网络访问。请对方在伙伴中设置公网会合中继后重新生成，或改由公网中继一方发起邀请。";
const INVALID_HUB_URL_MSG = "请填写可从公网访问的 HTTPS 中继地址";

function isBase64UrlToken(s: unknown, minLen: number, maxLen: number): s is string {
  return typeof s === "string" && s.length >= minLen && s.length <= maxLen && /^[A-Za-z0-9_-]+$/.test(s);
}

/** True strictly for loopback addresses (`127.0.0.0/8`, `::1`, or IPv4-mapped `::ffff:127.x`). */
export function isLoopbackIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] || "";
  if (!ip) return false;
  if (net.isIPv4(ip)) {
    const first = Number(ip.split(".")[0]);
    return first === 127;
  }
  if (net.isIPv6(ip)) {
    if (ip === "::1" || /^0*:0*:0*:0*:0*:0*:0*:0*1$/.test(ip)) return true;
    const mappedDot = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(ip);
    if (mappedDot) return Number(mappedDot[1]) === 127;
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1]!, 16);
      return ((hi >>> 8) & 0xff) === 127;
    }
  }
  return false;
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || isLoopbackIpAddress(host);
}

export interface ValidateFederationUrlOptions {
  allowLoopbackForTest?: boolean;
  lookup?: LookupFn;
  purpose?: "remote_invite" | "hub_config";
}

export interface ValidatedFederationUrl {
  normalizedUrl: string;
  url: URL;
  isLoopback: boolean;
}

/**
 * Validates and normalizes a target Relay base URL for cross-Relay federation.
 * Blocks non-HTTPS (outside explicit test loopback), embedded credentials, non-HTTP(S) schemes,
 * private/loopback/link-local/metadata IP literals, and DNS responses containing ANY blocked IP.
 */
export async function validateFederationRelayUrl(
  rawUrl: string,
  opts: ValidateFederationUrlOptions = {},
): Promise<ValidatedFederationUrl> {
  const purpose = opts.purpose ?? "remote_invite";
  const allowLoopback = opts.allowLoopbackForTest === true;
  const lookup = opts.lookup ?? defaultLookup;
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";

  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new TeaHttpError(
      400,
      "invalid_relay_url",
      purpose === "hub_config" ? INVALID_HUB_URL_MSG : "中继地址格式无效，请使用安全的 HTTPS 地址",
    );
  }

  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new TeaHttpError(
      400,
      "invalid_relay_url",
      purpose === "hub_config" ? INVALID_HUB_URL_MSG : "中继地址仅支持 HTTPS 协议",
    );
  }
  if (u.username || u.password) {
    throw new TeaHttpError(
      400,
      "invalid_relay_url",
      purpose === "hub_config" ? INVALID_HUB_URL_MSG : "中继地址不能包含账号或密码凭据",
    );
  }

  const host = u.hostname.trim().toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host) {
    throw new TeaHttpError(
      400,
      "invalid_relay_url",
      purpose === "hub_config" ? INVALID_HUB_URL_MSG : "缺少有效的中继主机名",
    );
  }

  const loopback = isLoopbackHost(host);
  const privateSuffix = host === "localhost" || PRIVATE_SUFFIXES.some((s) => host.endsWith(s));

  if (privateSuffix) {
    if (!(allowLoopback && loopback)) {
      throw new TeaHttpError(
        400,
        "private_relay_unreachable",
        purpose === "hub_config" ? INVALID_HUB_URL_MSG : UNREACHABLE_LOCAL_INVITE_MSG,
      );
    }
  } else if (net.isIP(host)) {
    if (isBlockedIp(host) && !(allowLoopback && isLoopbackIpAddress(host))) {
      throw new TeaHttpError(
        400,
        "private_relay_unreachable",
        purpose === "hub_config" ? INVALID_HUB_URL_MSG : UNREACHABLE_LOCAL_INVITE_MSG,
      );
    }
  }

  if (u.protocol !== "https:") {
    if (!(allowLoopback && u.protocol === "http:" && loopback)) {
      throw new TeaHttpError(
        400,
        "https_required",
        purpose === "hub_config" ? INVALID_HUB_URL_MSG : "跨中继通信仅支持 HTTPS 加密地址",
      );
    }
  }

  if (!net.isIP(host) && !loopback) {
    let records: Array<{ address: string; family: number }>;
    try {
      records = await lookup(host);
    } catch {
      throw new TeaHttpError(
        502,
        "federation_dns_failed",
        purpose === "hub_config" ? INVALID_HUB_URL_MSG : "无法解析对方中继域名，请检查地址是否正确",
      );
    }
    if (!records || records.length === 0) {
      throw new TeaHttpError(
        502,
        "federation_dns_failed",
        purpose === "hub_config" ? INVALID_HUB_URL_MSG : "对方中继域名未返回有效网络地址",
      );
    }
    for (const r of records) {
      if (isBlockedIp(r.address) && !(allowLoopback && isLoopbackIpAddress(r.address))) {
        throw new TeaHttpError(
          400,
          "private_relay_unreachable",
          purpose === "hub_config" ? INVALID_HUB_URL_MSG : UNREACHABLE_LOCAL_INVITE_MSG,
        );
      }
    }
  }

  const normalizedUrl = normalizeTeaRelayBaseUrl(trimmed);
  if (!normalizedUrl) {
    throw new TeaHttpError(
      400,
      "invalid_relay_url",
      purpose === "hub_config" ? INVALID_HUB_URL_MSG : "中继地址格式无效",
    );
  }
  return { normalizedUrl, url: u, isLoopback: loopback };
}

/**
 * Validates a zero-knowledge rendezvous hub Relay URL for `PUT /v1/tea/federation/config`.
 * Accepts empty string to clear the setting, rejects private/SSRF URLs, and rejects self-loops.
 */
export async function validateFederationHubConfigUrl(
  rawUrl: string,
  ownRelayUrl: string | null | undefined,
  opts: Omit<ValidateFederationUrlOptions, "purpose"> = {},
): Promise<string> {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return "";
  const validated = await validateFederationRelayUrl(trimmed, {
    ...opts,
    purpose: "hub_config",
  });
  if (ownRelayUrl && isSameTeaRelayBaseUrl(validated.normalizedUrl, ownRelayUrl)) {
    throw new TeaHttpError(400, "self_hub_forbidden", "不能将当前中继自身设为会合中继");
  }
  return validated.normalizedUrl;
}

/** Bounded per-IP sliding-window rate limiter for `/v1/tea/federation/*`. */
export class TeaFederationRateLimiter {
  private readonly buckets = new Map<string, { count: number; windowStart: number }>();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxEntries: number;

  constructor(opts?: { windowMs?: number; maxRequests?: number; maxEntries?: number }) {
    this.windowMs = opts?.windowMs ?? TEA_FEDERATION_RATE_LIMIT_WINDOW_MS;
    this.maxRequests = opts?.maxRequests ?? TEA_FEDERATION_RATE_LIMIT_MAX_REQUESTS;
    this.maxEntries = opts?.maxEntries ?? TEA_FEDERATION_RATE_LIMIT_MAX_ENTRIES;
  }

  isRateLimited(ip: string, now = Date.now()): boolean {
    const key = ip || "?";
    const cur = this.buckets.get(key);
    if (cur && now - cur.windowStart < this.windowMs) {
      if (cur.count >= this.maxRequests) return true;
      cur.count += 1;
      return false;
    }
    if (cur) this.buckets.delete(key);
    if (this.buckets.size >= this.maxEntries) {
      for (const [k, v] of this.buckets) {
        if (now - v.windowStart >= this.windowMs) this.buckets.delete(k);
      }
      while (this.buckets.size >= this.maxEntries) {
        const oldest = this.buckets.keys().next().value;
        if (oldest === undefined) break;
        this.buckets.delete(oldest);
      }
    }
    this.buckets.set(key, { count: 1, windowStart: now });
    return false;
  }
}

const MAX_FEDERATION_JSON_DEPTH = 12;

/**
 * Recursively rejects any `TEA_FORBIDDEN_PLAINTEXT_FIELDS` on zero-knowledge federation endpoints.
 * Uses cycle detection (`WeakSet`) and fails closed on excessive nesting depth so deep objects
 * can never evade the plaintext guardrail.
 */
export function assertNoForbiddenPlaintextFields(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): void {
  if (!value || typeof value !== "object") return;
  if (depth > MAX_FEDERATION_JSON_DEPTH) {
    throw new TeaHttpError(
      400,
      "invalid_payload_depth",
      "跨中继请求体嵌套层级过深，已拒绝处理",
    );
  }
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenPlaintextFields(item, depth + 1, seen);
    return;
  }
  const rec = value as Record<string, unknown>;
  for (const forbidden of TEA_FORBIDDEN_PLAINTEXT_FIELDS) {
    if (Object.hasOwn(rec, forbidden)) {
      throw new TeaHttpError(
        400,
        "plaintext_forbidden",
        "中继严禁接收明文消息字段，请仅上传端到端密文信封",
      );
    }
  }
  for (const v of Object.values(rec)) {
    if (v && typeof v === "object") {
      assertNoForbiddenPlaintextFields(v, depth + 1, seen);
    }
  }
}

export interface VerifiedInboundFederationAuth {
  remoteFedPubKey: string;
  timestampMs: number;
  nonce: string;
}

/**
 * Verifies Ed25519 headers (`X-Tea-Fed-*`), bounded clock skew, and atomic anti-replay nonce
 * consumption for inbound cross-Relay S2S HTTP requests.
 */
export function verifyInboundFederationHttpRequest(params: {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  pathWithQuery: string;
  bodyRaw: string;
  consumeNonce: (pubKey: string, nonce: string, now: number) => boolean;
  now?: number;
}): VerifiedInboundFederationAuth {
  const headerOf = (name: string): string => {
    const raw = params.headers[name] ?? params.headers[name.toLowerCase()];
    if (Array.isArray(raw)) return (raw[0] ?? "").trim();
    return typeof raw === "string" ? raw.trim() : "";
  };

  const remoteFedPubKey = headerOf(TEA_FEDERATION_HEADERS.pubKey);
  const tsRaw = headerOf(TEA_FEDERATION_HEADERS.timestamp);
  const nonce = headerOf(TEA_FEDERATION_HEADERS.nonce);
  const signature = headerOf(TEA_FEDERATION_HEADERS.signature);

  if (
    !isBase64UrlToken(remoteFedPubKey, 40, 64) ||
    !isBase64UrlToken(nonce, 12, 96) ||
    !isBase64UrlToken(signature, 80, 128) ||
    !/^\d{10,16}$/.test(tsRaw)
  ) {
    throw new TeaHttpError(401, "fed_auth_missing", "缺少有效的跨中继签名鉴权头");
  }

  const timestampMs = Number(tsRaw);
  const now = params.now ?? Date.now();
  if (!Number.isSafeInteger(timestampMs) || Math.abs(now - timestampMs) > TEA_FEDERATION_MAX_CLOCK_SKEW_MS) {
    throw new TeaHttpError(401, "fed_clock_skew", "跨中继请求时间戳超出允许偏差范围");
  }

  const sigValid = verifyTeaFederationRequest({
    signPublicKey: remoteFedPubKey,
    signature,
    method: params.method,
    pathWithQuery: params.pathWithQuery,
    bodyRaw: params.bodyRaw,
    timestampMs,
    nonce,
  });
  if (!sigValid) {
    throw new TeaHttpError(401, "fed_invalid_signature", "跨中继请求签名校验失败");
  }

  const fresh = params.consumeNonce(remoteFedPubKey, nonce, now);
  if (!fresh) {
    throw new TeaHttpError(409, "fed_nonce_replay", "检测到重复的跨中继请求凭证，已拒绝重放");
  }

  return { remoteFedPubKey, timestampMs, nonce };
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const txt = await res.text();
    if (Buffer.byteLength(txt, "utf8") > maxBytes) {
      throw new TeaHttpError(502, "federation_response_too_large", "对方中继返回内容超出大小限制");
    }
    return txt;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new TeaHttpError(502, "federation_response_too_large", "对方中继返回内容超出大小限制");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseFederationErrorBody(status: number, text: string): TeaHttpError {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
    const code = typeof parsed?.error?.code === "string" && parsed.error.code ? parsed.error.code : "federation_error";
    const msg =
      typeof parsed?.error?.message === "string" && parsed.error.message
        ? parsed.error.message
        : `对方中继请求失败（${status}）`;
    return new TeaHttpError(status >= 400 && status < 600 ? status : 502, code, msg);
  } catch {
    if (status === 404) {
      return new TeaHttpError(404, "federation_not_supported", "对方中继版本暂不支持跨中继邀请或链接不存在");
    }
    return new TeaHttpError(status >= 400 && status < 600 ? status : 502, "federation_error", `对方中继请求失败（${status}）`);
  }
}

export interface OutboundFederationRequestOptions {
  targetRelayUrl: string;
  method: "GET" | "POST";
  pathWithQuery: string;
  body?: unknown;
  signer?: { signPublicKey: string; signPrivateKey: string };
  allowLoopbackForTest?: boolean;
  lookup?: LookupFn;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  activeControllers?: Set<AbortController>;
}

/**
 * Performs a strictly SSRF-checked, redirect-disabled, bounded-size outbound HTTP request to
 * another Herdr Pocket Relay, optionally signed with this Relay's Ed25519 federation keypair.
 */
export async function federationFetchJson<T>(opts: OutboundFederationRequestOptions): Promise<T> {
  const validated = await validateFederationRelayUrl(opts.targetRelayUrl, {
    allowLoopbackForTest: opts.allowLoopbackForTest,
    lookup: opts.lookup,
  });
  const basePath = validated.url.pathname.replace(/\/+$/, "");
  const fullPathWithQuery = `${basePath}${opts.pathWithQuery}`;
  const fullUrl = `${validated.url.origin}${fullPathWithQuery}`;
  const bodyRaw = opts.body !== undefined ? JSON.stringify(opts.body) : "";
  if (Buffer.byteLength(bodyRaw, "utf8") > TEA_FEDERATION_MAX_BODY_BYTES) {
    throw new TeaHttpError(413, "payload_too_large", "跨中继请求体积超出上限");
  }

  const headers: Record<string, string> = {
    accept: "application/json",
  };
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (opts.signer) {
    const timestampMs = Date.now();
    const nonce = generateTeaFederationNonce();
    const sig = signTeaFederationRequest({
      signPrivateKey: opts.signer.signPrivateKey,
      method: opts.method,
      pathWithQuery: opts.pathWithQuery,
      bodyRaw,
      timestampMs,
      nonce,
    });
    headers[TEA_FEDERATION_HEADERS.pubKey] = opts.signer.signPublicKey;
    headers[TEA_FEDERATION_HEADERS.timestamp] = String(timestampMs);
    headers[TEA_FEDERATION_HEADERS.nonce] = nonce;
    headers[TEA_FEDERATION_HEADERS.signature] = sig;
  }

  const controller = new AbortController();
  opts.activeControllers?.add(controller);
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? TEA_FEDERATION_HTTP_TIMEOUT_MS);
  const fetchFn = opts.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await fetchFn(fullUrl, {
      method: opts.method,
      headers,
      ...(opts.body !== undefined ? { body: bodyRaw } : {}),
      redirect: "error",
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof TeaHttpError) throw err;
    throw new TeaHttpError(502, "federation_unreachable", "无法连接到对方中继服务器，请确认对方中继在线且可公网访问");
  } finally {
    clearTimeout(timer);
    opts.activeControllers?.delete(controller);
  }

  const text = await readBoundedResponseText(res, TEA_FEDERATION_MAX_BODY_BYTES);
  if (!res.ok) {
    throw parseFederationErrorBody(res.status, text);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new TeaHttpError(502, "federation_invalid_response", "对方中继返回了无法解析的响应");
  }
}

/** Runs async side-effects with a strict concurrency cap so fan-out never starves sockets. */
export async function runBoundedConcurrency<T>(
  items: readonly T[],
  worker: (item: T) => Promise<void>,
  concurrency: number = TEA_FEDERATION_FANOUT_CONCURRENCY,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
}
