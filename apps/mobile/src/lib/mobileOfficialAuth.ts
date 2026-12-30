/**
 * Mobile Official Server & GitHub/Google OAuth 2.0 Control-Plane Client + Secure Storage.
 *
 * Security invariants:
 * - Zero top-level React Native imports so every protocol & security invariant executes directly in Node tests.
 * - Clean degradation: plain self-hosted Relays without OAuth enabled report `enabled: false` with zero UI noise.
 * - Strict fragment-only callback parsing (`#sessionToken=...&provider=...&tenantId=...&expiresAt=...&state=...`),
 *   explicitly rejecting query-string token leaks, wrong callback targets, malformed/expired payloads, and
 *   mismatched OAuth `state` values.
 * - Strict control-plane separation (`authPlane: "control_plane"`, `canDecryptE2eeContent: false`) while
 *   supporting `POST /v1/auth/device` tenant device enrollment and `POST /v1/auth/pair-code` host pairing.
 * - All log helpers strictly redact session tokens, device tokens, and Bearer headers.
 */
import type { Device } from "@herdr-pocket/protocol";

export type MobileOAuthProvider = "github" | "google";
export const MOBILE_OAUTH_PROVIDERS = ["github", "google"] as const;
/** Canonical mobile app deep-link callback allowlisted by the Relay and `app.json`. */
export const CANONICAL_MOBILE_OAUTH_REDIRECT_URI = "herdrpocket://auth/callback";
/** Controlled app deep-link callback targets accepted by mobile callback verification. */
export const ALLOWED_MOBILE_OAUTH_DEEP_LINK_CALLBACKS: readonly string[] = [
  CANONICAL_MOBILE_OAUTH_REDIRECT_URI,
  "herdr-pocket://auth/callback",
  "atmamis://auth/callback",
];
/** SecureStore key holding the verified OAuth account session (never plaintext in logs). */
export const OFFICIAL_OAUTH_SESSION_STORAGE_KEY = "herdr-pocket.official-oauth-session.v1";
/** SecureStore key holding short-lived in-flight OAuth `state` metadata across OS app reloads. */
export const OFFICIAL_OAUTH_PENDING_STORAGE_KEY = "herdr-pocket.official-oauth-pending.v1";
/** Timeout for quick `/v1/auth/providers` capability probes on server URLs. */
export const OAUTH_PROBE_TIMEOUT_MS = 5_000;
/** Timeout for interactive OAuth start / verify / device enrollment / logout requests. */
export const OAUTH_HTTP_TIMEOUT_MS = 8_000;

export interface MobileAuthProvidersSummary {
  readonly enabled: boolean;
  readonly github: { readonly enabled: boolean };
  readonly google: { readonly enabled: boolean };
  readonly providers: { readonly github: { readonly enabled: boolean }; readonly google: { readonly enabled: boolean } };
  readonly boundary: { readonly authPlane: "control_plane"; readonly canDecryptE2eeContent: false };
}

export interface MobileOAuthStartResult {
  readonly provider: MobileOAuthProvider;
  readonly authorizeUrl: string;
  readonly state: string;
  readonly codeChallenge?: string;
  readonly codeChallengeMethod?: "S256";
  readonly codeVerifier?: string;
  readonly expiresAt: number;
}

export interface MobileOAuthCallbackSession {
  readonly sessionToken: string;
  readonly provider: MobileOAuthProvider;
  readonly tenantId: string;
  readonly expiresAt: number;
  readonly state?: string;
}

export type ParseOAuthCallbackFailureReason =
  | "invalid_url"
  | "unexpected_callback_target"
  | "query_token_leak"
  | "missing_fragment"
  | "oauth_error"
  | "missing_session_token"
  | "invalid_provider"
  | "missing_tenant_id"
  | "invalid_expires_at"
  | "state_mismatch"
  | "provider_mismatch"
  | "session_expired";

export type ParseOAuthCallbackResult =
  | { readonly ok: true; readonly session: MobileOAuthCallbackSession }
  | { readonly ok: false; readonly reason: ParseOAuthCallbackFailureReason; readonly message: string; readonly errorCode?: string };

export interface MobileOAuthAccount {
  readonly id: string;
  readonly tenantId: string;
  readonly displayName: string;
  readonly primaryEmail?: string;
  readonly avatarUrl?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface MobileOAuthIdentity {
  readonly provider: MobileOAuthProvider;
  readonly providerUserId: string;
  readonly accountId: string;
  readonly email?: string;
  readonly emailVerified: boolean;
  readonly username?: string;
  readonly linkedAt: number;
}

export interface MobileOAuthMeResponse {
  readonly account: MobileOAuthAccount;
  readonly tenantId: string;
  readonly provider: MobileOAuthProvider;
  readonly identities: readonly MobileOAuthIdentity[];
  readonly expiresAt: number;
  readonly authPlane: "control_plane";
  readonly canDecryptE2eeContent: false;
}

export interface MobileOAuthDeviceEnrollment {
  readonly ok: true;
  readonly device: Device;
  readonly token: string;
  readonly tenantId: string;
  readonly account?: MobileOAuthAccount;
  readonly provider?: MobileOAuthProvider;
}

export interface MobileOAuthPairCodeResult {
  readonly ok: true;
  readonly code: string;
  readonly kind: "host" | "viewer";
  readonly expiresAt: number;
  readonly tenantId: string;
}

export interface MobileOAuthLogoutResult {
  readonly ok: true;
  readonly alreadyExpired?: boolean;
}

export interface StoredOfficialAuthSession {
  readonly serverUrl: string;
  readonly sessionToken: string;
  readonly provider: MobileOAuthProvider;
  readonly tenantId: string;
  readonly expiresAt: number;
  readonly account?: MobileOAuthAccount;
  readonly savedAt: number;
}

export interface PendingOAuthLoginAttempt {
  readonly serverUrl: string;
  readonly provider: MobileOAuthProvider;
  readonly state: string;
  readonly expiresAt: number;
}

export interface MobileOfficialAuthStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

export interface MobileOfficialAuthRequestOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export class MobileOfficialAuthError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "MobileOfficialAuthError";
    this.status = status;
    this.code = code;
  }
}

const QUERY_LEAK_PARAM_NAMES = new Set(["sessiontoken", "session_token", "token", "access_token", "id_token", "refresh_token"]);
const CONTROL_OR_WHITESPACE_RE = /[\s\x00-\x1f\x7f]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function isMobileOAuthProvider(value: unknown): value is MobileOAuthProvider {
  return value === "github" || value === "google";
}

export function formatOAuthProviderLabel(provider: MobileOAuthProvider): string {
  return provider === "github" ? "GitHub" : "Google";
}

export function createDisabledAuthProvidersSummary(): MobileAuthProvidersSummary {
  return {
    enabled: false,
    github: { enabled: false },
    google: { enabled: false },
    providers: { github: { enabled: false }, google: { enabled: false } },
    boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
  };
}

/** Normalizes a candidate Relay HTTP(S) base URL; returns `null` for mock, non-HTTP, credentials, or incomplete hosts. */
export function normalizeOfficialServerUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_OR_WHITESPACE_RE.test(trimmed) || /^mock:\/\//i.test(trimmed)) return null;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  if (hasScheme && !/^https?:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  const validHost = LOOPBACK_HOSTS.has(host) || IPV4_RE.test(host) || (host.includes(".") && !host.startsWith(".") && !host.endsWith("."));
  if (!host || !validHost) return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function isAllowedClientRedirectUri(rawUri: string): boolean {
  const uri = rawUri.trim();
  if (!uri || uri.length > 512 || CONTROL_OR_WHITESPACE_RE.test(uri) || uri.includes("..")) return false;
  if (ALLOWED_MOBILE_OAUTH_DEEP_LINK_CALLBACKS.includes(uri)) return true;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (parsed.protocol === "https:" && parsed.pathname.startsWith("/auth/callback")) return true;
  return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) && parsed.port !== "" && parsed.pathname.startsWith("/auth/callback");
}

function isSafeAuthorizeUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  return parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()));
}

/** True when a URL targets one of the allowlisted OAuth callback endpoints (ignoring query/fragment). */
export function isOfficialOAuthCallbackUrl(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_OR_WHITESPACE_RE.test(trimmed)) return false;
  const base = trimmed.split("#", 1)[0]!.split("?", 1)[0]!;
  if (ALLOWED_MOBILE_OAUTH_DEEP_LINK_CALLBACKS.includes(base)) return true;
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:" && parsed.pathname === "/auth/callback") return true;
  return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) && parsed.port !== "" && parsed.pathname === "/auth/callback";
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function parseAccountRecord(raw: unknown): MobileOAuthAccount | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const tenantId = typeof r.tenantId === "string" ? r.tenantId.trim() : "";
  const displayName = typeof r.displayName === "string" ? r.displayName.trim() : "";
  if (!id || !tenantId || !displayName) return null;
  const primaryEmail = typeof r.primaryEmail === "string" && r.primaryEmail.trim() ? r.primaryEmail.trim() : undefined;
  const rawAvatar = typeof r.avatarUrl === "string" ? r.avatarUrl.trim() : "";
  const avatarUrl = rawAvatar && /^https:\/\//i.test(rawAvatar) ? rawAvatar : undefined;
  const createdAt = typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : 0;
  const updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : createdAt;
  return { id, tenantId, displayName, ...(primaryEmail ? { primaryEmail } : {}), ...(avatarUrl ? { avatarUrl } : {}), createdAt, updatedAt };
}

function parseIdentityRecord(raw: unknown): MobileOAuthIdentity | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!isMobileOAuthProvider(r.provider)) return null;
  const providerUserId = typeof r.providerUserId === "string" ? r.providerUserId.trim() : "";
  const accountId = typeof r.accountId === "string" ? r.accountId.trim() : "";
  if (!providerUserId || !accountId) return null;
  const email = typeof r.email === "string" && r.email.trim() ? r.email.trim() : undefined;
  const username = typeof r.username === "string" && r.username.trim() ? r.username.trim() : undefined;
  const linkedAt = typeof r.linkedAt === "number" && Number.isFinite(r.linkedAt) ? r.linkedAt : 0;
  return { provider: r.provider, providerUserId, accountId, ...(email ? { email } : {}), emailVerified: r.emailVerified === true, ...(username ? { username } : {}), linkedAt };
}

function requireAuthedServer(serverUrl: string, sessionToken: string): { base: string; token: string } {
  const base = normalizeOfficialServerUrl(serverUrl);
  if (!base) throw new MobileOfficialAuthError(400, "invalid_server_url", "服务器地址无效");
  const token = sessionToken.trim();
  if (!token || CONTROL_OR_WHITESPACE_RE.test(token)) {
    throw new MobileOfficialAuthError(401, "missing_session_token", "登录凭证无效");
  }
  return { base, token };
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  options?: MobileOfficialAuthRequestOptions,
  defaultTimeoutMs = OAUTH_HTTP_TIMEOUT_MS,
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> | null }> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const externalSignal = options?.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? defaultTimeoutMs);
  (timer as { unref?: () => void }).unref?.();
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal });
    const parsed = (await res.json().catch(() => null)) as unknown;
    const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    return { status: res.status, ok: res.ok, body };
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new MobileOfficialAuthError(408, "timeout", "服务器响应超时，请稍后重试");
    }
    throw new MobileOfficialAuthError(0, "network_error", "无法连接服务器，请检查地址与网络");
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

function extractApiError(status: number, body: Record<string, unknown> | null, fallbackMsg: string): MobileOfficialAuthError {
  const errObj = body?.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : null;
  const code = typeof errObj?.code === "string" && errObj.code.trim() ? errObj.code.trim() : `http_${status}`;
  const rawMsg = typeof errObj?.message === "string" && errObj.message.trim() ? errObj.message.trim() : fallbackMsg;
  return new MobileOfficialAuthError(status, code, redactOfficialAuthText(rawMsg));
}

/** Probes `GET /v1/auth/providers`; cleanly degrades to disabled on self-hosted Relays (404/501/network/mock). */
export async function fetchAuthProviders(
  serverUrl: string,
  options?: MobileOfficialAuthRequestOptions,
): Promise<MobileAuthProvidersSummary> {
  const base = normalizeOfficialServerUrl(serverUrl);
  if (!base) return createDisabledAuthProvidersSummary();
  try {
    const res = await fetchJsonWithTimeout(`${base}/v1/auth/providers`, { method: "GET", headers: { Accept: "application/json" } }, options, OAUTH_PROBE_TIMEOUT_MS);
    if (!res.ok || !res.body) return createDisabledAuthProvidersSummary();
    const nested = res.body.providers && typeof res.body.providers === "object" ? (res.body.providers as Record<string, unknown>) : res.body;
    const ghEnabled = (nested.github as Record<string, unknown> | undefined)?.enabled === true;
    const ggEnabled = (nested.google as Record<string, unknown> | undefined)?.enabled === true;
    return {
      enabled: ghEnabled || ggEnabled,
      github: { enabled: ghEnabled },
      google: { enabled: ggEnabled },
      providers: { github: { enabled: ghEnabled }, google: { enabled: ggEnabled } },
      boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
    };
  } catch {
    return createDisabledAuthProvidersSummary();
  }
}

/** Calls `POST /v1/auth/oauth/:provider/start` with `{ clientRedirectUri }` to start PKCE OAuth login. */
export async function startOAuthLogin(
  serverUrl: string,
  provider: MobileOAuthProvider,
  clientRedirectUri = CANONICAL_MOBILE_OAUTH_REDIRECT_URI,
  options?: MobileOfficialAuthRequestOptions,
): Promise<MobileOAuthStartResult> {
  const base = normalizeOfficialServerUrl(serverUrl);
  if (!base) throw new MobileOfficialAuthError(400, "invalid_server_url", "服务器地址无效");
  if (!isMobileOAuthProvider(provider)) throw new MobileOfficialAuthError(400, "invalid_provider", "不支持的登录方式");
  const cleanRedirect = clientRedirectUri.trim();
  if (!isAllowedClientRedirectUri(cleanRedirect)) throw new MobileOfficialAuthError(400, "invalid_redirect_uri", "回调地址不在允许范围内");

  const res = await fetchJsonWithTimeout(
    `${base}/v1/auth/oauth/${provider}/start`,
    { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ clientRedirectUri: cleanRedirect }) },
    options,
  );
  if (!res.ok || !res.body) throw extractApiError(res.status, res.body, `发起 ${formatOAuthProviderLabel(provider)} 登录失败`);

  const authorizeUrl = typeof res.body.authorizeUrl === "string" ? res.body.authorizeUrl.trim() : "";
  const state = typeof res.body.state === "string" ? res.body.state.trim() : "";
  const expiresAt = typeof res.body.expiresAt === "number" ? res.body.expiresAt : Number(res.body.expiresAt);
  if (!authorizeUrl || !isSafeAuthorizeUrl(authorizeUrl)) throw new MobileOfficialAuthError(502, "invalid_authorize_url", "服务器返回的授权链接无效");
  if (!state || CONTROL_OR_WHITESPACE_RE.test(state)) throw new MobileOfficialAuthError(502, "invalid_oauth_state", "服务器返回的登录状态参数无效");
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) throw new MobileOfficialAuthError(502, "invalid_expires_at", "服务器返回的登录有效期无效");

  const codeChallenge = typeof res.body.codeChallenge === "string" && res.body.codeChallenge.trim() ? res.body.codeChallenge.trim() : undefined;
  const codeChallengeMethod = res.body.codeChallengeMethod === "S256" ? "S256" : undefined;
  const codeVerifier = typeof res.body.codeVerifier === "string" && res.body.codeVerifier.trim() ? res.body.codeVerifier.trim() : undefined;
  return { provider, authorizeUrl, state, ...(codeChallenge ? { codeChallenge } : {}), ...(codeChallengeMethod ? { codeChallengeMethod } : {}), ...(codeVerifier ? { codeVerifier } : {}), expiresAt };
}

/**
 * Strictly parses an OAuth deep-link callback URL's `#fragment`.
 * Rejects query-string token leaks, non-allowlisted callback targets, missing/expired fields, and mismatched state/provider.
 */
export function parseOAuthCallbackFragment(
  callbackUrl: string,
  options?: { readonly expectedState?: string; readonly expectedProvider?: MobileOAuthProvider; readonly nowMs?: number },
): ParseOAuthCallbackResult {
  if (typeof callbackUrl !== "string") return { ok: false, reason: "invalid_url", message: "回调链接无效" };
  const trimmed = callbackUrl.trim();
  if (!trimmed || CONTROL_OR_WHITESPACE_RE.test(trimmed)) return { ok: false, reason: "invalid_url", message: "回调链接无效" };
  if (!isOfficialOAuthCallbackUrl(trimmed)) return { ok: false, reason: "unexpected_callback_target", message: "回调地址不匹配" };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_url", message: "回调链接无法解析" };
  }
  for (const [key] of parsed.searchParams.entries()) {
    if (QUERY_LEAK_PARAM_NAMES.has(key.toLowerCase())) {
      return { ok: false, reason: "query_token_leak", message: "拒绝从 URL 查询参数接收登录凭证，请通过安全片段返回" };
    }
  }
  const queryError = parsed.searchParams.get("error")?.trim();
  if (queryError) {
    return { ok: false, reason: "oauth_error", errorCode: queryError, message: queryError === "access_denied" ? "已取消账号授权" : "账号授权未完成，请重试" };
  }
  const rawHash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : "";
  if (!rawHash) return { ok: false, reason: "missing_fragment", message: "回调缺少安全登录片段" };

  const frag = new URLSearchParams(rawHash);
  const fragError = frag.get("error")?.trim();
  if (fragError) {
    return { ok: false, reason: "oauth_error", errorCode: fragError, message: fragError === "access_denied" ? "已取消账号授权" : "账号授权未完成，请重试" };
  }
  const sessionToken = frag.get("sessionToken")?.trim() ?? "";
  if (!sessionToken || CONTROL_OR_WHITESPACE_RE.test(sessionToken)) return { ok: false, reason: "missing_session_token", message: "回调缺少有效登录凭证" };
  const rawProvider = frag.get("provider")?.trim() ?? "";
  if (!isMobileOAuthProvider(rawProvider)) return { ok: false, reason: "invalid_provider", message: "回调中的登录方式无效" };
  if (options?.expectedProvider && rawProvider !== options.expectedProvider) return { ok: false, reason: "provider_mismatch", message: "回调登录方式与发起请求不一致" };
  const tenantId = frag.get("tenantId")?.trim() ?? "";
  if (!tenantId || CONTROL_OR_WHITESPACE_RE.test(tenantId)) return { ok: false, reason: "missing_tenant_id", message: "回调缺少租户标识" };

  const rawExpiresAt = frag.get("expiresAt")?.trim() ?? "";
  const expiresAt = rawExpiresAt ? Number(rawExpiresAt) : Number.NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return { ok: false, reason: "invalid_expires_at", message: "回调中的有效期格式无效" };
  if (options?.nowMs !== undefined && expiresAt <= options.nowMs) return { ok: false, reason: "session_expired", message: "登录凭证已过期，请重新登录" };

  const rawState = frag.get("state")?.trim() ?? "";
  if (rawState && CONTROL_OR_WHITESPACE_RE.test(rawState)) return { ok: false, reason: "state_mismatch", message: "登录状态校验失败，请重新发起登录" };
  if (options?.expectedState !== undefined) {
    const expected = options.expectedState.trim();
    if (!expected || !rawState || !constantTimeEqual(rawState, expected)) {
      return { ok: false, reason: "state_mismatch", message: "登录状态校验失败或已过期，请重新发起登录" };
    }
  }
  return { ok: true, session: { sessionToken, provider: rawProvider, tenantId, expiresAt, ...(rawState ? { state: rawState } : {}) } };
}

/** Verifies an incoming OAuth callback strictly against a tracked in-flight `/start` attempt. */
export function verifyPendingOAuthCallback(
  callbackUrl: string,
  pending: PendingOAuthLoginAttempt,
  nowMs = Date.now(),
): ParseOAuthCallbackResult {
  if (!Number.isFinite(pending.expiresAt) || pending.expiresAt <= nowMs) {
    return { ok: false, reason: "session_expired", message: "本次登录请求已超时，请重新发起" };
  }
  return parseOAuthCallbackFragment(callbackUrl, { expectedState: pending.state, expectedProvider: pending.provider, nowMs });
}

/** Fetches the verified control-plane account profile via `GET /v1/auth/me`. */
export async function fetchOAuthMe(
  serverUrl: string,
  sessionToken: string,
  options?: MobileOfficialAuthRequestOptions,
): Promise<MobileOAuthMeResponse> {
  const { base, token } = requireAuthedServer(serverUrl, sessionToken);
  const res = await fetchJsonWithTimeout(`${base}/v1/auth/me`, { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }, options);
  if (!res.ok || !res.body) throw extractApiError(res.status, res.body, "获取账号信息失败，请重新登录");

  const account = parseAccountRecord(res.body.account);
  const tenantId = typeof res.body.tenantId === "string" ? res.body.tenantId.trim() : "";
  const provider = res.body.provider;
  const expiresAt = typeof res.body.expiresAt === "number" ? res.body.expiresAt : Number(res.body.expiresAt);
  if (!account || !tenantId || !isMobileOAuthProvider(provider) || !Number.isFinite(expiresAt) || expiresAt <= 0) {
    throw new MobileOfficialAuthError(502, "invalid_me_payload", "服务器返回的账号信息格式无效");
  }
  const identities = Array.isArray(res.body.identities) ? res.body.identities.map(parseIdentityRecord).filter((x): x is MobileOAuthIdentity => x !== null) : [];
  return { account, tenantId, provider, identities, expiresAt, authPlane: "control_plane", canDecryptE2eeContent: false };
}

/** Enrolls this mobile device directly against the Relay via `POST /v1/auth/device`. */
export async function enrollOAuthDevice(
  serverUrl: string,
  sessionToken: string,
  deviceName?: string,
  options?: MobileOfficialAuthRequestOptions & { readonly platform?: string },
): Promise<MobileOAuthDeviceEnrollment> {
  const { base, token } = requireAuthedServer(serverUrl, sessionToken);
  const cleanName = deviceName?.trim();
  const payload = { kind: "viewer", ...(cleanName ? { name: cleanName.slice(0, 64) } : {}), ...(options?.platform ? { platform: options.platform } : {}) };
  const res = await fetchJsonWithTimeout(
    `${base}/v1/auth/device`,
    { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(payload) },
    options,
  );
  if (!res.ok || !res.body) throw extractApiError(res.status, res.body, "注册移动设备失败");

  const device = res.body.device && typeof res.body.device === "object" ? (res.body.device as Device) : null;
  const deviceToken = typeof res.body.token === "string" ? res.body.token.trim() : "";
  const tenantId = typeof res.body.tenantId === "string" ? res.body.tenantId.trim() : "";
  if (!device || typeof device.id !== "string" || !device.id.trim() || !deviceToken || !tenantId) {
    throw new MobileOfficialAuthError(502, "invalid_device_enrollment", "服务器返回的设备注册信息无效");
  }
  const account = parseAccountRecord(res.body.account) ?? undefined;
  const provider = isMobileOAuthProvider(res.body.provider) ? res.body.provider : undefined;
  return { ok: true, device, token: deviceToken, tenantId, ...(account ? { account } : {}), ...(provider ? { provider } : {}) };
}

/** Mints a one-time computer pairing code bound to the signed-in tenant via `POST /v1/auth/pair-code`. */
export async function mintOAuthPairCode(
  serverUrl: string,
  sessionToken: string,
  options?: MobileOfficialAuthRequestOptions,
): Promise<MobileOAuthPairCodeResult> {
  const { base, token } = requireAuthedServer(serverUrl, sessionToken);
  const res = await fetchJsonWithTimeout(
    `${base}/v1/auth/pair-code`,
    { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: "{}" },
    options,
  );
  if (!res.ok || !res.body) throw extractApiError(res.status, res.body, "生成电脑配对码失败");
  const code = typeof res.body.code === "string" ? res.body.code.trim() : "";
  const kind = res.body.kind === "viewer" ? "viewer" : "host";
  const expiresAt = typeof res.body.expiresAt === "number" ? res.body.expiresAt : Number(res.body.expiresAt);
  const tenantId = typeof res.body.tenantId === "string" ? res.body.tenantId.trim() : "";
  if (!code || !tenantId || !Number.isFinite(expiresAt) || expiresAt <= 0) {
    throw new MobileOfficialAuthError(502, "invalid_pair_code_response", "服务器返回的配对码格式无效");
  }
  return { ok: true, code, kind, expiresAt, tenantId };
}

/** Revokes the current OAuth session via `POST /v1/auth/logout`. */
export async function logoutOAuthSession(
  serverUrl: string,
  sessionToken: string,
  options?: MobileOfficialAuthRequestOptions,
): Promise<MobileOAuthLogoutResult> {
  const base = normalizeOfficialServerUrl(serverUrl);
  if (!base) throw new MobileOfficialAuthError(400, "invalid_server_url", "服务器地址无效");
  const token = sessionToken.trim();
  if (!token || CONTROL_OR_WHITESPACE_RE.test(token)) return { ok: true, alreadyExpired: true };
  const res = await fetchJsonWithTimeout(`${base}/v1/auth/logout`, { method: "POST", headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }, options);
  if (res.ok) return { ok: true };
  if (res.status === 401) return { ok: true, alreadyExpired: true };
  throw extractApiError(res.status, res.body, "退出登录失败，请稍后重试");
}

const defaultSecureStorage: MobileOfficialAuthStorage = {
  async getItem(key) {
    try { return (await (await import("expo-secure-store")).getItemAsync(key)) ?? null; } catch { return null; }
  },
  async setItem(key, value) {
    await (await import("expo-secure-store")).setItemAsync(key, value);
  },
  async deleteItem(key) {
    try { await (await import("expo-secure-store")).deleteItemAsync(key); } catch { /* ignore */ }
  },
};

export async function saveOfficialAuthSession(
  session: StoredOfficialAuthSession,
  storage: MobileOfficialAuthStorage = defaultSecureStorage,
): Promise<void> {
  const serverUrl = normalizeOfficialServerUrl(session.serverUrl);
  if (!serverUrl || !session.sessionToken.trim()) throw new MobileOfficialAuthError(400, "invalid_session", "无法保存无效的登录会话");
  const compact: StoredOfficialAuthSession = {
    serverUrl,
    sessionToken: session.sessionToken.trim(),
    provider: session.provider,
    tenantId: session.tenantId.trim(),
    expiresAt: session.expiresAt,
    ...(session.account ? { account: session.account } : {}),
    savedAt: Number.isFinite(session.savedAt) ? session.savedAt : Date.now(),
  };
  await storage.setItem(OFFICIAL_OAUTH_SESSION_STORAGE_KEY, JSON.stringify(compact));
}

export async function loadOfficialAuthSession(options?: {
  readonly serverUrl?: string | null;
  readonly nowMs?: number;
  readonly storage?: MobileOfficialAuthStorage;
}): Promise<StoredOfficialAuthSession | null> {
  const storage = options?.storage ?? defaultSecureStorage;
  const nowMs = options?.nowMs ?? Date.now();
  const raw = await storage.getItem(OFFICIAL_OAUTH_SESSION_STORAGE_KEY).catch(() => null);
  if (!raw) return null;
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object") throw new Error("bad");
    parsed = obj as Record<string, unknown>;
  } catch {
    await storage.deleteItem(OFFICIAL_OAUTH_SESSION_STORAGE_KEY).catch(() => undefined);
    return null;
  }
  const serverUrl = normalizeOfficialServerUrl(typeof parsed.serverUrl === "string" ? parsed.serverUrl : null);
  const sessionToken = typeof parsed.sessionToken === "string" ? parsed.sessionToken.trim() : "";
  const tenantId = typeof parsed.tenantId === "string" ? parsed.tenantId.trim() : "";
  const expiresAt = typeof parsed.expiresAt === "number" ? parsed.expiresAt : Number(parsed.expiresAt);
  const savedAt = typeof parsed.savedAt === "number" && Number.isFinite(parsed.savedAt) ? parsed.savedAt : 0;
  if (!serverUrl || !sessionToken || CONTROL_OR_WHITESPACE_RE.test(sessionToken) || !isMobileOAuthProvider(parsed.provider) || !tenantId || !Number.isFinite(expiresAt) || expiresAt <= nowMs) {
    await storage.deleteItem(OFFICIAL_OAUTH_SESSION_STORAGE_KEY).catch(() => undefined);
    return null;
  }
  if (options?.serverUrl && normalizeOfficialServerUrl(options.serverUrl) !== serverUrl) return null;
  const account = parseAccountRecord(parsed.account) ?? undefined;
  return { serverUrl, sessionToken, provider: parsed.provider, tenantId, expiresAt, ...(account ? { account } : {}), savedAt };
}

export async function clearOfficialAuthSession(storage: MobileOfficialAuthStorage = defaultSecureStorage): Promise<void> {
  await storage.deleteItem(OFFICIAL_OAUTH_SESSION_STORAGE_KEY).catch(() => undefined);
}

export async function savePendingOAuthAttempt(
  attempt: PendingOAuthLoginAttempt,
  storage: MobileOfficialAuthStorage = defaultSecureStorage,
): Promise<void> {
  const serverUrl = normalizeOfficialServerUrl(attempt.serverUrl);
  if (!serverUrl || !attempt.state.trim()) return;
  await storage.setItem(OFFICIAL_OAUTH_PENDING_STORAGE_KEY, JSON.stringify({ serverUrl, provider: attempt.provider, state: attempt.state.trim(), expiresAt: attempt.expiresAt })).catch(() => undefined);
}

export async function loadPendingOAuthAttempt(options?: {
  readonly nowMs?: number;
  readonly storage?: MobileOfficialAuthStorage;
}): Promise<PendingOAuthLoginAttempt | null> {
  const storage = options?.storage ?? defaultSecureStorage;
  const nowMs = options?.nowMs ?? Date.now();
  const raw = await storage.getItem(OFFICIAL_OAUTH_PENDING_STORAGE_KEY).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const serverUrl = normalizeOfficialServerUrl(typeof parsed.serverUrl === "string" ? parsed.serverUrl : null);
    const state = typeof parsed.state === "string" ? parsed.state.trim() : "";
    const expiresAt = typeof parsed.expiresAt === "number" ? parsed.expiresAt : Number(parsed.expiresAt);
    if (!serverUrl || !state || !isMobileOAuthProvider(parsed.provider) || !Number.isFinite(expiresAt) || expiresAt <= nowMs) {
      await storage.deleteItem(OFFICIAL_OAUTH_PENDING_STORAGE_KEY).catch(() => undefined);
      return null;
    }
    return { serverUrl, provider: parsed.provider, state, expiresAt };
  } catch {
    await storage.deleteItem(OFFICIAL_OAUTH_PENDING_STORAGE_KEY).catch(() => undefined);
    return null;
  }
}

export async function clearPendingOAuthAttempt(storage: MobileOfficialAuthStorage = defaultSecureStorage): Promise<void> {
  await storage.deleteItem(OFFICIAL_OAUTH_PENDING_STORAGE_KEY).catch(() => undefined);
}

/** Scrubs session tokens, Bearer headers, and callback fragment secrets before any logging or display. */
export function redactOfficialAuthText(input: string): string {
  return input
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/([?&#](?:sessionToken|session_token|access_token|id_token|refresh_token|token)=)[^&#\s]+/gi, "$1[REDACTED]")
    .replace(/("(?:sessionToken|token|access_token|id_token|refresh_token)"\s*:\s*")[^"]+(")/gi, "$1[REDACTED]$2");
}

/** Builds a strictly token-free structured log summary for diagnostics. */
export function summarizeOfficialAuthForLog(
  session: StoredOfficialAuthSession | MobileOAuthCallbackSession | null,
): Record<string, unknown> {
  if (!session) return { signedIn: false };
  const serverHost = "serverUrl" in session && typeof session.serverUrl === "string" ? session.serverUrl.replace(/^https?:\/\//i, "") : undefined;
  return { signedIn: true, provider: session.provider, tenantId: session.tenantId, expiresAt: session.expiresAt, ...(serverHost ? { serverHost } : {}), hasSessionToken: Boolean(session.sessionToken) };
}
