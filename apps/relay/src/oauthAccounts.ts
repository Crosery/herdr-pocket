/**
 * GitHub OAuth 2.0 & Google OAuth 2.0 / OIDC Control-Plane Account Login (`T-033`).
 *
 * Security invariants:
 * - Clean degradation: when `RELAY_OAUTH_GITHUB_*` and `RELAY_OAUTH_GOOGLE_*` are unset,
 *   all providers report `enabled: false` with zero impact on self-hosted relays.
 * - Mandatory PKCE (`S256`), cryptographically random single-use `state`, OIDC `nonce`,
 *   and strict `redirect_uri` allowlist validation (zero open redirects).
 * - Google OIDC strictly verifies `iss`, `aud`, `exp`, `nonce`, signature (rejects `alg=none`),
 *   uses TTL-cached JWKS with an 8s AbortController timeout, and REJECTS unverified emails.
 * - Strict control-plane vs content-plane boundary: OAuth login sessions prove account/tenant
 *   ownership ONLY (`canDecryptE2eeContent: false`) and NEVER carry or unlock E2EE keys.
 * - Client callback redirects pass session tokens strictly in the URL `#fragment` (never query
 *   strings or server logs), and third-party OAuth tokens are never persisted to SQLite.
 */
import { createHash, createPublicKey, createVerify, randomBytes, timingSafeEqual, type JsonWebKey as CryptoJsonWebKey } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extractBearerToken, readHttpJson } from "./httpAuth.ts";
import {
  OAuthStore,
  OAuthStoreError,
  type OAuthAccountRecord,
  type OAuthIdentityRecord,
  type OAuthProvider,
  type VerifiedOAuthSession,
} from "./oauthStore.ts";

export const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60_000;
export const DEFAULT_OAUTH_SESSION_TTL_SEC = 7 * 24 * 3_600;
/** Default in-memory TTL for Google OIDC JWKS certificates (1 hour). */
export const DEFAULT_GOOGLE_JWKS_CACHE_TTL_MS = 60 * 60_000;
/** Hard AbortController timeout for upstream Google OIDC JWKS fetches (8 seconds). */
export const DEFAULT_GOOGLE_JWKS_FETCH_TIMEOUT_MS = 8_000;
/** Canonical mobile/desktop app deep-link callback registered across Info.plist, app.json, and protocol. */
export const CANONICAL_DEEP_LINK_CALLBACK = "herdrpocket://auth/callback";
const CONTROLLED_DEEP_LINK_CALLBACKS = new Set<string>([
  CANONICAL_DEEP_LINK_CALLBACK,
  "herdr-pocket://auth/callback",
  "atmamis://auth/callback",
]);
const MAX_JWKS_CACHE_ENTRIES = 16;

const DEFAULT_ENDPOINTS = {
  githubAuthorize: "https://github.com/login/oauth/authorize",
  githubToken: "https://github.com/login/oauth/access_token",
  githubUser: "https://api.github.com/user",
  githubEmails: "https://api.github.com/user/emails",
  googleAuthorize: "https://accounts.google.com/o/oauth2/v2/auth",
  googleToken: "https://oauth2.googleapis.com/token",
  googleUserinfo: "https://openidconnect.googleapis.com/v1/userinfo",
  googleJwks: "https://www.googleapis.com/oauth2/v3/certs",
} as const;

export interface OAuthEndpoints {
  readonly githubAuthorize?: string; readonly githubToken?: string; readonly githubUser?: string; readonly githubEmails?: string;
  readonly googleAuthorize?: string; readonly googleToken?: string; readonly googleUserinfo?: string; readonly googleJwks?: string;
}

export interface GoogleIdTokenClaims {
  readonly iss: string; readonly aud: string; readonly sub: string; readonly exp: number;
  readonly nonce?: string; readonly email?: string; readonly email_verified?: boolean; readonly name?: string; readonly picture?: string;
}

export type GoogleIdTokenVerifier = (
  idToken: string,
  expected: { readonly audience: string; readonly nonce: string; readonly nowMs: number },
) => Promise<GoogleIdTokenClaims> | GoogleIdTokenClaims;

export interface OAuthConfig {
  readonly github?: { readonly clientId: string; readonly clientSecret: string };
  readonly google?: { readonly clientId: string; readonly clientSecret: string };
  readonly allowedRedirectUris: readonly string[];
  readonly allowLoopbackRedirect: boolean;
  readonly sessionTtlSec: number;
  readonly stateTtlMs: number;
  readonly endpoints?: OAuthEndpoints;
}

export interface OAuthAccountsOptions {
  readonly store: OAuthStore;
  readonly config: OAuthConfig;
  readonly getPublicUrl: (req?: IncomingMessage) => string;
  readonly fetchImpl?: typeof fetch;
  readonly googleIdTokenVerifier?: GoogleIdTokenVerifier;
  readonly jwksCacheTtlMs?: number;
  readonly jwksFetchTimeoutMs?: number;
  readonly now?: () => number;
}

export class OAuthAccountError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "OAuthAccountError";
    this.status = status;
    this.code = code;
  }
}

type Env = Record<string, string | undefined>;

function optionalHttpEndpoint(raw: string | undefined): string | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  try {
    const u = new URL(s);
    if (u.protocol === "https:" || u.protocol === "http:") return u.toString();
  } catch {
    // ignore invalid override
  }
  return undefined;
}

/** Loads GitHub & Google OAuth 2.0 settings from environment variables (disabled cleanly when unset). */
export function loadOAuthConfig(env: Env): OAuthConfig {
  const ghId = env.RELAY_OAUTH_GITHUB_CLIENT_ID?.trim();
  const ghSecret = env.RELAY_OAUTH_GITHUB_CLIENT_SECRET?.trim();
  const gId = env.RELAY_OAUTH_GOOGLE_CLIENT_ID?.trim();
  const gSecret = env.RELAY_OAUTH_GOOGLE_CLIENT_SECRET?.trim();
  const rawAllowed = (env.RELAY_OAUTH_ALLOWED_REDIRECT_URIS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const rawTtl = Number(env.RELAY_OAUTH_SESSION_TTL_SEC ?? "");
  const sessionTtlSec =
    Number.isFinite(rawTtl) && rawTtl >= 300 && rawTtl <= 30 * 24 * 3_600
      ? Math.floor(rawTtl)
      : DEFAULT_OAUTH_SESSION_TTL_SEC;
  const endpoints: OAuthEndpoints = {
    ...(optionalHttpEndpoint(env.RELAY_OAUTH_GITHUB_AUTHORIZE_URL) ? { githubAuthorize: optionalHttpEndpoint(env.RELAY_OAUTH_GITHUB_AUTHORIZE_URL) } : {}),
    ...(optionalHttpEndpoint(env.RELAY_OAUTH_GITHUB_TOKEN_URL) ? { githubToken: optionalHttpEndpoint(env.RELAY_OAUTH_GITHUB_TOKEN_URL) } : {}),
    ...(optionalHttpEndpoint(env.RELAY_OAUTH_GITHUB_USER_URL) ? { githubUser: optionalHttpEndpoint(env.RELAY_OAUTH_GITHUB_USER_URL) } : {}),
    ...(optionalHttpEndpoint(env.RELAY_OAUTH_GITHUB_EMAILS_URL) ? { githubEmails: optionalHttpEndpoint(env.RELAY_OAUTH_GITHUB_EMAILS_URL) } : {}),
    ...(optionalHttpEndpoint(env.RELAY_OAUTH_GOOGLE_AUTHORIZE_URL) ? { googleAuthorize: optionalHttpEndpoint(env.RELAY_OAUTH_GOOGLE_AUTHORIZE_URL) } : {}),
    ...(optionalHttpEndpoint(env.RELAY_OAUTH_GOOGLE_TOKEN_URL) ? { googleToken: optionalHttpEndpoint(env.RELAY_OAUTH_GOOGLE_TOKEN_URL) } : {}),
    ...(optionalHttpEndpoint(env.RELAY_OAUTH_GOOGLE_USERINFO_URL) ? { googleUserinfo: optionalHttpEndpoint(env.RELAY_OAUTH_GOOGLE_USERINFO_URL) } : {}),
    ...(optionalHttpEndpoint(env.RELAY_OAUTH_GOOGLE_JWKS_URL) ? { googleJwks: optionalHttpEndpoint(env.RELAY_OAUTH_GOOGLE_JWKS_URL) } : {}),
  };

  return {
    ...(ghId && ghSecret ? { github: { clientId: ghId, clientSecret: ghSecret } } : {}),
    ...(gId && gSecret ? { google: { clientId: gId, clientSecret: gSecret } } : {}),
    allowedRedirectUris: rawAllowed,
    allowLoopbackRedirect: env.RELAY_OAUTH_ALLOW_LOOPBACK_REDIRECT !== "0",
    sessionTtlSec,
    stateTtlMs: DEFAULT_OAUTH_STATE_TTL_MS,
    ...(Object.keys(endpoints).length > 0 ? { endpoints } : {}),
  };
}

/** Computes RFC 7636 PKCE S256 code challenge from a high-entropy verifier. */
export function computePkceS256Challenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Validates an OAuth `redirect_uri` against strict same-origin, explicit allowlist,
 * controlled loopback, or controlled app deep-link rules (blocks all open redirects).
 */
export function validateOAuthRedirectUri(
  rawUri: string,
  provider: OAuthProvider,
  config: OAuthConfig,
  publicUrl?: string,
): string {
  const uri = rawUri.trim();
  if (!uri || uri.length > 512 || /[\s\\]/.test(uri) || uri.includes("..")) {
    throw new OAuthAccountError(400, "invalid_redirect_uri", "redirect_uri is malformed or contains illegal characters");
  }
  if (CONTROLLED_DEEP_LINK_CALLBACKS.has(uri)) return uri;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new OAuthAccountError(400, "invalid_redirect_uri", "redirect_uri is not a valid URL");
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new OAuthAccountError(400, "invalid_redirect_uri", "redirect_uri must not include credentials or fragment");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new OAuthAccountError(400, "invalid_redirect_uri", "redirect_uri scheme is not allowed");
  }
  const normalized = `${parsed.origin}${parsed.pathname}`;
  if (parsed.search) {
    throw new OAuthAccountError(400, "invalid_redirect_uri", "redirect_uri must not embed query parameters");
  }
  for (const allowed of config.allowedRedirectUris) {
    if (normalized === allowed.trim()) return normalized;
  }
  if (publicUrl) {
    try {
      const pub = new URL(publicUrl);
      const pubBase = pub.pathname.replace(/\/+$/, "");
      const sameOriginAllowed = [
        `${pub.origin}${pubBase}/v1/auth/oauth/${provider}/callback`,
        `${pub.origin}${pubBase}/app/auth-return`,
        `${pub.origin}${pubBase}/h5/auth-return`,
      ];
      if (sameOriginAllowed.includes(normalized)) return normalized;
    } catch {
      // ignore invalid publicUrl
    }
  }
  if (
    config.allowLoopbackRedirect &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
    parsed.port !== "" &&
    parsed.pathname.startsWith("/auth/callback")
  ) {
    return normalized;
  }
  throw new OAuthAccountError(400, "redirect_uri_not_allowed", "redirect_uri is not in the allowlist");
}

function decodeJwtPart<T>(segment: string, label: string): T {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T;
  } catch {
    throw new OAuthAccountError(401, "invalid_id_token", `malformed Google OIDC ${label}`);
  }
}

interface JwksCacheEntry {
  readonly keys: Array<Record<string, unknown>>;
  readonly expiresAt: number;
}

function parseCacheControlMaxAgeMs(header: string | null): number | null {
  if (!header) return null;
  const match = /\bmax-age=(\d+)\b/i.exec(header);
  if (!match) return null;
  const sec = Number(match[1]);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : null;
}

async function fetchJwksKeysWithTimeout(
  jwksUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  cacheTtlMs: number,
  nowMs: number,
  cache: Map<string, JwksCacheEntry>,
): Promise<Array<Record<string, unknown>>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let jwksRes: Response;
  try {
    jwksRes = await fetchImpl(jwksUrl, { headers: { Accept: "application/json" }, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new OAuthAccountError(504, "oidc_jwks_timeout", "timed out fetching Google OIDC JWKS");
    }
    throw new OAuthAccountError(502, "oidc_jwks_unavailable", "failed to fetch Google OIDC JWKS");
  } finally {
    clearTimeout(timer);
  }
  if (!jwksRes.ok) throw new OAuthAccountError(502, "oidc_jwks_unavailable", "failed to fetch Google OIDC JWKS");
  const jwks = (await jwksRes.json()) as { keys?: Array<Record<string, unknown>> };
  const keys = Array.isArray(jwks.keys) ? jwks.keys : [];
  const ccMaxAgeMs = parseCacheControlMaxAgeMs(jwksRes.headers.get("cache-control"));
  const effectiveTtlMs = ccMaxAgeMs !== null ? Math.min(cacheTtlMs, ccMaxAgeMs) : cacheTtlMs;
  if (effectiveTtlMs > 0) {
    if (!cache.has(jwksUrl) && cache.size >= MAX_JWKS_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(jwksUrl, { keys, expiresAt: nowMs + effectiveTtlMs });
  }
  return keys;
}

async function verifyGoogleIdTokenWithJwks(
  idToken: string,
  jwksUrl: string,
  fetchImpl: typeof fetch,
  opts: { cache: Map<string, JwksCacheEntry>; cacheTtlMs: number; timeoutMs: number; nowMs: number },
): Promise<GoogleIdTokenClaims> {
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new OAuthAccountError(401, "invalid_id_token", "Google id_token must have 3 JWT segments");
  }
  const [rawHeader, rawPayload, rawSig] = parts;
  const header = decodeJwtPart<{ alg?: string; kid?: string }>(rawHeader!, "header");
  if (!header.alg || header.alg.toLowerCase() === "none" || header.alg !== "RS256") {
    throw new OAuthAccountError(401, "invalid_id_token", `unsupported or insecure JWT alg "${String(header.alg)}"`);
  }
  const cached = opts.cache.get(jwksUrl);
  const servedFromCache = Boolean(cached && cached.expiresAt > opts.nowMs);
  let keys = servedFromCache
    ? cached!.keys
    : await fetchJwksKeysWithTimeout(jwksUrl, fetchImpl, opts.timeoutMs, opts.cacheTtlMs, opts.nowMs, opts.cache);
  let jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  if (!jwk && servedFromCache) {
    // Key rotation fallback: refresh JWKS once on cache kid miss.
    keys = await fetchJwksKeysWithTimeout(jwksUrl, fetchImpl, opts.timeoutMs, opts.cacheTtlMs, opts.nowMs, opts.cache);
    jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  }
  if (!jwk) throw new OAuthAccountError(401, "invalid_id_token", "no matching Google OIDC signing key found");
  const publicKey = createPublicKey({ key: jwk as unknown as CryptoJsonWebKey, format: "jwk" });
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${rawHeader}.${rawPayload}`);
  verifier.end();
  if (!verifier.verify(publicKey, Buffer.from(rawSig!, "base64url"))) {
    throw new OAuthAccountError(401, "invalid_id_token", "Google id_token signature verification failed");
  }
  return decodeJwtPart<GoogleIdTokenClaims>(rawPayload!, "payload");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

export class OAuthAccountsService {
  private readonly store: OAuthStore;
  private readonly config: OAuthConfig;
  private readonly getPublicUrl: (req?: IncomingMessage) => string;
  private readonly fetchImpl: typeof fetch;
  private readonly googleIdTokenVerifier?: GoogleIdTokenVerifier;
  private readonly jwksCacheTtlMs: number;
  private readonly jwksFetchTimeoutMs: number;
  private readonly jwksCache = new Map<string, JwksCacheEntry>();
  private readonly now: () => number;

  constructor(opts: OAuthAccountsOptions) {
    this.store = opts.store;
    this.config = opts.config;
    this.getPublicUrl = opts.getPublicUrl;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.googleIdTokenVerifier = opts.googleIdTokenVerifier;
    this.jwksCacheTtlMs = opts.jwksCacheTtlMs ?? DEFAULT_GOOGLE_JWKS_CACHE_TTL_MS;
    this.jwksFetchTimeoutMs = opts.jwksFetchTimeoutMs ?? DEFAULT_GOOGLE_JWKS_FETCH_TIMEOUT_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  private ep(): Required<OAuthEndpoints> {
    return { ...DEFAULT_ENDPOINTS, ...this.config.endpoints };
  }

  isProviderEnabled(provider: OAuthProvider): boolean {
    return provider === "github" ? Boolean(this.config.github) : Boolean(this.config.google);
  }

  providersSummary(): {
    readonly enabled: boolean;
    readonly providers: { readonly github: { readonly enabled: boolean }; readonly google: { readonly enabled: boolean } };
    readonly boundary: { readonly authPlane: "control_plane"; readonly canDecryptE2eeContent: false };
  } {
    const gh = this.isProviderEnabled("github");
    const gg = this.isProviderEnabled("google");
    return {
      enabled: gh || gg,
      providers: { github: { enabled: gh }, google: { enabled: gg } },
      boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
    };
  }

  /** Verifies a Bearer OAuth session token from an incoming HTTP request. */
  authenticateRequest(req: IncomingMessage): VerifiedOAuthSession | null {
    const bearer = extractBearerToken(req);
    return bearer ? this.store.verifySessionToken(bearer, this.now()) : null;
  }

  /** Starts a PKCE S256 + single-use state + nonce OAuth authorization flow. */
  startAuthorization(
    provider: OAuthProvider,
    params: { readonly redirectUri?: string; readonly clientRedirectUri?: string; readonly linkAccountId?: string; readonly publicUrl?: string },
  ): { readonly provider: OAuthProvider; readonly authorizeUrl: string; readonly state: string; readonly codeChallenge: string; readonly codeChallengeMethod: "S256"; readonly expiresAt: number } {
    if (!this.isProviderEnabled(provider)) {
      throw new OAuthAccountError(503, "oauth_provider_disabled", `OAuth provider "${provider}" is not configured`);
    }
    const nowMs = this.now();
    this.store.pruneExpiredStates(nowMs);
    this.store.pruneExpiredSessions(nowMs);
    const pubUrl = params.publicUrl ?? this.getPublicUrl();
    const defaultRedirect = `${pubUrl.replace(/\/+$/, "")}/v1/auth/oauth/${provider}/callback`;
    const redirectUri = validateOAuthRedirectUri(params.redirectUri ?? defaultRedirect, provider, this.config, pubUrl);
    const validatedClientRedirect = params.clientRedirectUri
      ? validateOAuthRedirectUri(params.clientRedirectUri, provider, this.config, pubUrl)
      : undefined;

    const state = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = computePkceS256Challenge(codeVerifier);
    const nonce = randomBytes(24).toString("base64url");
    const expiresAt = nowMs + this.config.stateTtlMs;

    this.store.saveState({
      rawState: state,
      provider,
      codeVerifier,
      nonce,
      redirectUri,
      ...(validatedClientRedirect && validatedClientRedirect !== defaultRedirect
        ? { clientRedirectUri: validatedClientRedirect }
        : {}),
      linkAccountId: params.linkAccountId,
      expiresAt,
    });

    const ep = this.ep();
    const authUrl = new URL(provider === "github" ? ep.githubAuthorize : ep.googleAuthorize);
    if (provider === "github") {
      authUrl.searchParams.set("client_id", this.config.github!.clientId);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("scope", "read:user user:email");
    } else {
      authUrl.searchParams.set("client_id", this.config.google!.clientId);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", "openid email profile");
      authUrl.searchParams.set("nonce", nonce);
    }
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    return { provider, authorizeUrl: authUrl.toString(), state, codeChallenge, codeChallengeMethod: "S256", expiresAt };
  }

  /** Completes the OAuth 2.0 / OIDC callback, validates PKCE/state/nonce/email, and mints a control-plane session. */
  async completeCallback(
    provider: OAuthProvider,
    params: {
      readonly code: string;
      readonly state: string;
      readonly redirectUri?: string;
      readonly clientRedirectUriCheck?: string;
      readonly codeVerifierCheck?: string;
    },
  ): Promise<{
    readonly sessionToken: string;
    readonly expiresAt: number;
    readonly provider: OAuthProvider;
    readonly account: OAuthAccountRecord;
    readonly tenantId: string;
    readonly identities: readonly OAuthIdentityRecord[];
    readonly authPlane: "control_plane";
    readonly canDecryptE2eeContent: false;
    readonly clientRedirectUri?: string;
  }> {
    if (!this.isProviderEnabled(provider)) {
      throw new OAuthAccountError(503, "oauth_provider_disabled", `OAuth provider "${provider}" is not configured`);
    }
    const code = params.code.trim();
    const state = params.state.trim();
    if (!code || !state) {
      throw new OAuthAccountError(400, "missing_oauth_params", "code and state are required");
    }
    const nowMs = this.now();
    const stateRec = this.store.consumeStateOnce(provider, state, nowMs);
    if (!stateRec) {
      throw new OAuthAccountError(401, "invalid_or_replayed_state", "OAuth state is invalid, expired, or already used");
    }
    if (params.redirectUri && params.redirectUri.trim() !== stateRec.redirectUri) {
      throw new OAuthAccountError(400, "redirect_uri_mismatch", "callback redirect_uri does not match authorization request");
    }
    if (stateRec.clientRedirectUri && params.clientRedirectUriCheck && params.clientRedirectUriCheck !== stateRec.clientRedirectUri) {
      throw new OAuthAccountError(400, "redirect_uri_mismatch", "callback client_redirect_uri cannot override state-bound target");
    }
    if (params.codeVerifierCheck !== undefined) {
      const expectedChallenge = computePkceS256Challenge(stateRec.codeVerifier);
      const actualChallenge = computePkceS256Challenge(params.codeVerifierCheck);
      if (!constantTimeStringEqual(expectedChallenge, actualChallenge)) {
        throw new OAuthAccountError(401, "pkce_verification_failed", "PKCE S256 verification failed");
      }
    }

    const profile =
      provider === "github"
        ? await this.exchangeGitHub(code, stateRec.redirectUri, stateRec.codeVerifier)
        : await this.exchangeGoogle(code, stateRec.redirectUri, stateRec.codeVerifier, stateRec.nonce, nowMs);

    const { account, identities } = this.store.upsertAccountForIdentity({
      provider,
      providerUserId: profile.providerUserId,
      displayName: profile.displayName,
      email: profile.email,
      emailVerified: profile.emailVerified,
      username: "username" in profile && typeof profile.username === "string" ? profile.username : undefined,
      avatarUrl: profile.avatarUrl,
      linkAccountId: stateRec.linkAccountId,
      nowMs,
    });

    this.store.pruneExpiredSessions(nowMs);
    const session = this.store.issueSession(account, provider, this.config.sessionTtlSec, nowMs);
    return {
      sessionToken: session.sessionToken,
      expiresAt: session.expiresAt,
      provider,
      account,
      tenantId: account.tenantId,
      identities,
      authPlane: "control_plane",
      canDecryptE2eeContent: false,
      ...(stateRec.clientRedirectUri ? { clientRedirectUri: stateRec.clientRedirectUri } : {}),
    };
  }

  private async exchangeGitHub(code: string, redirectUri: string, codeVerifier: string): Promise<{
    providerUserId: string; displayName: string; email?: string; emailVerified: boolean; username?: string; avatarUrl?: string;
  }> {
    const ep = this.ep();
    const gh = this.config.github!;
    const tokenRes = await this.fetchImpl(ep.githubToken, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: gh.clientId, client_secret: gh.clientSecret, code, redirect_uri: redirectUri, code_verifier: codeVerifier }).toString(),
    });
    const tokenJson = (await tokenRes.json().catch(() => null)) as
      | { access_token?: string; error?: string; error_description?: string }
      | null;
    if (!tokenRes.ok || !tokenJson?.access_token) {
      const codeName = tokenJson?.error === "pkce_verification_failed" ? "pkce_verification_failed" : "oauth_token_exchange_failed";
      throw new OAuthAccountError(401, codeName, tokenJson?.error_description ?? "GitHub OAuth token exchange failed");
    }

    // Access token lives strictly in local scope and is never stored in SQLite.
    const ghHeaders = {
      Authorization: `Bearer ${tokenJson.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "herdr-pocket-relay",
    };
    const userRes = await this.fetchImpl(ep.githubUser, { headers: ghHeaders });
    if (!userRes.ok) throw new OAuthAccountError(502, "github_profile_failed", "failed to fetch GitHub user profile");
    const user = (await userRes.json()) as { id?: number | string; login?: string; name?: string; email?: string | null; avatar_url?: string };
    if (user.id === undefined || user.id === null || String(user.id).trim() === "") {
      throw new OAuthAccountError(502, "github_profile_failed", "GitHub user profile missing id");
    }

    let email: string | undefined;
    let emailVerified = false;
    try {
      const emailsRes = await this.fetchImpl(ep.githubEmails, { headers: ghHeaders });
      if (emailsRes.ok) {
        const list = (await emailsRes.json()) as Array<{ email?: string; primary?: boolean; verified?: boolean }>;
        const primaryVerified = list.find((e) => e.primary && e.verified && e.email) ?? list.find((e) => e.verified && e.email);
        if (primaryVerified?.email) {
          email = primaryVerified.email;
          emailVerified = true;
        }
      }
    } catch {
      // Optional fallback: if /user/emails is unreachable, keep email unverified (never auto-merged).
    }
    if (!email && typeof user.email === "string" && user.email.trim()) email = user.email.trim();

    return {
      providerUserId: String(user.id),
      displayName: (user.name || user.login || "GitHub User").trim(),
      ...(email ? { email } : {}),
      emailVerified,
      ...(user.login ? { username: user.login } : {}),
      ...(user.avatar_url ? { avatarUrl: user.avatar_url } : {}),
    };
  }

  private async exchangeGoogle(
    code: string, redirectUri: string, codeVerifier: string, expectedNonce: string, nowMs: number,
  ): Promise<{ providerUserId: string; displayName: string; email?: string; emailVerified: boolean; avatarUrl?: string }> {
    const ep = this.ep();
    const gg = this.config.google!;
    const tokenRes = await this.fetchImpl(ep.googleToken, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: gg.clientId, client_secret: gg.clientSecret, code, redirect_uri: redirectUri, code_verifier: codeVerifier }).toString(),
    });
    const tokenJson = (await tokenRes.json().catch(() => null)) as
      | { id_token?: string; access_token?: string; error?: string; error_description?: string }
      | null;
    if (!tokenRes.ok || !tokenJson?.id_token) {
      const codeName = tokenJson?.error === "pkce_verification_failed" ? "pkce_verification_failed" : "oauth_token_exchange_failed";
      throw new OAuthAccountError(401, codeName, tokenJson?.error_description ?? "Google OAuth token exchange failed");
    }

    const claims = this.googleIdTokenVerifier
      ? await this.googleIdTokenVerifier(tokenJson.id_token, { audience: gg.clientId, nonce: expectedNonce, nowMs })
      : await verifyGoogleIdTokenWithJwks(tokenJson.id_token, ep.googleJwks, this.fetchImpl, {
          cache: this.jwksCache,
          cacheTtlMs: this.jwksCacheTtlMs,
          timeoutMs: this.jwksFetchTimeoutMs,
          nowMs,
        });

    if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") {
      throw new OAuthAccountError(401, "invalid_id_token_issuer", "Google id_token issuer mismatch");
    }
    if (claims.aud !== gg.clientId) {
      throw new OAuthAccountError(401, "invalid_id_token_audience", "Google id_token audience mismatch");
    }
    if (!Number.isFinite(claims.exp) || claims.exp <= Math.floor(nowMs / 1000)) {
      throw new OAuthAccountError(401, "expired_id_token", "Google id_token has expired");
    }
    if (!claims.nonce || !constantTimeStringEqual(claims.nonce, expectedNonce)) {
      throw new OAuthAccountError(401, "invalid_id_token_nonce", "Google id_token nonce mismatch");
    }
    if (!claims.sub || !claims.sub.trim()) {
      throw new OAuthAccountError(401, "invalid_id_token", "Google id_token missing subject");
    }
    if (claims.email_verified !== true) {
      throw new OAuthAccountError(
        403,
        "email_not_verified",
        "Google account email must be verified before signing in or merging accounts",
      );
    }

    return {
      providerUserId: claims.sub.trim(),
      displayName: (claims.name || claims.email || "Google User").trim(),
      ...(claims.email ? { email: claims.email } : {}),
      emailVerified: true,
      ...(claims.picture ? { avatarUrl: claims.picture } : {}),
    };
  }

  /** Handles `/v1/auth/*` HTTP routes; returns `true` when matched and handled. */
  async handleHttp(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> {
    if (req.method === "GET" && path === "/v1/auth/providers") {
      sendJson(res, 200, this.providersSummary());
      return true;
    }

    const startMatch = /^\/v1\/auth\/oauth\/(github|google)\/start$/.exec(path);
    if (startMatch && req.method === "POST") {
      const provider = startMatch[1] as OAuthProvider;
      try {
        const body = (await readHttpJson(req)) ?? {};
        let linkAccountId: string | undefined;
        if (body.mode === "link") {
          const session = this.authenticateRequest(req);
          if (!session) {
            sendJson(res, 401, { error: { code: "unauthorized", message: "valid OAuth session required to link identity" } });
            return true;
          }
          linkAccountId = session.account.id;
        }
        const started = this.startAuthorization(provider, {
          redirectUri: typeof body.redirectUri === "string" ? body.redirectUri : undefined,
          clientRedirectUri: typeof body.clientRedirectUri === "string" ? body.clientRedirectUri : undefined,
          linkAccountId,
          publicUrl: this.getPublicUrl(req),
        });
        sendJson(res, 200, started);
      } catch (err) {
        this.sendError(res, err);
      }
      return true;
    }

    const cbMatch = /^\/v1\/auth\/oauth\/(github|google)\/callback$/.exec(path);
    if (cbMatch && req.method === "GET") {
      const provider = cbMatch[1] as OAuthProvider;
      try {
        const pubUrl = this.getPublicUrl(req);
        const sameOriginCallback = `${pubUrl.replace(/\/+$/, "")}/v1/auth/oauth/${provider}/callback`;
        const rawState = url.searchParams.get("state") ?? "";
        const rawRedirectParam =
          url.searchParams.get("redirect_uri") ?? url.searchParams.get("client_redirect_uri") ?? undefined;
        let queryClientRedirect: string | undefined;
        let callbackRedirectCheck: string | undefined;
        if (rawRedirectParam !== undefined) {
          const validated = validateOAuthRedirectUri(rawRedirectParam, provider, this.config, pubUrl);
          if (validated === sameOriginCallback) callbackRedirectCheck = validated;
          else queryClientRedirect = validated;
        }

        const result = await this.completeCallback(provider, {
          code: url.searchParams.get("code") ?? "",
          state: rawState,
          redirectUri: callbackRedirectCheck,
          clientRedirectUriCheck: queryClientRedirect,
          codeVerifierCheck: url.searchParams.get("code_verifier") ?? undefined,
        });
        // State-bound clientRedirectUri (persisted in SQLite oauth_states) is authoritative and survives restarts.
        const clientRedirectTarget = result.clientRedirectUri ?? queryClientRedirect;

        if (clientRedirectTarget) {
          // Deliver session via URL fragment (#...) so tokens never appear in server access logs or Referer headers.
          const fragment = new URLSearchParams({
            sessionToken: result.sessionToken,
            provider: result.provider,
            tenantId: result.tenantId,
            expiresAt: String(result.expiresAt),
            ...(rawState ? { state: rawState } : {}),
          });
          res.writeHead(302, {
            Location: `${clientRedirectTarget}#${fragment.toString()}`,
            "Cache-Control": "no-store",
            Pragma: "no-cache",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
          });
          res.end();
          return true;
        }
        const { clientRedirectUri: _omitRedirect, ...jsonResult } = result;
        sendJson(res, 200, jsonResult);
      } catch (err) {
        this.sendError(res, err);
      }
      return true;
    }

    if (req.method === "GET" && path === "/v1/auth/me") {
      const session = this.authenticateRequest(req);
      if (!session) {
        sendJson(res, 401, { error: { code: "unauthorized", message: "invalid or expired session token" } });
        return true;
      }
      sendJson(res, 200, {
        account: session.account,
        tenantId: session.account.tenantId,
        provider: session.provider,
        identities: session.identities,
        expiresAt: session.expiresAt,
        authPlane: session.tenantContext.authPlane,
        canDecryptE2eeContent: session.tenantContext.canDecryptE2eeContent,
      });
      return true;
    }

    if (req.method === "POST" && path === "/v1/auth/logout") {
      const bearer = extractBearerToken(req);
      if (!bearer || !this.store.revokeSession(bearer, this.now())) {
        sendJson(res, 401, { error: { code: "unauthorized", message: "invalid or expired session token" } });
        return true;
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    const unlinkMatch = /^\/v1\/auth\/identities\/(github|google)$/.exec(path);
    if (unlinkMatch && req.method === "DELETE") {
      const session = this.authenticateRequest(req);
      if (!session) {
        sendJson(res, 401, { error: { code: "unauthorized", message: "invalid or expired session token" } });
        return true;
      }
      try {
        const remaining = this.store.unlinkIdentity(session.account.id, unlinkMatch[1] as OAuthProvider);
        sendJson(res, 200, { ok: true, identities: remaining });
      } catch (err) {
        this.sendError(res, err);
      }
      return true;
    }

    return false;
  }

  private sendError(res: ServerResponse, err: unknown): void {
    if (err instanceof OAuthAccountError || err instanceof OAuthStoreError) {
      sendJson(res, err.status, { error: { code: err.code, message: err.message } });
      return;
    }
    sendJson(res, 500, { error: { code: "internal", message: "internal authentication error" } });
  }
}
