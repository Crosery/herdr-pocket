/**
 * Feishu / Lark RFC 8628 Personal User-Identity OAuth Device Flow & AES-256-GCM Vault.
 *
 * Security invariants:
 * - Pins all auth/API endpoints and returned verification URIs strictly via `pinHttpsHost`
 *   with `redirect: "error"` (SSRF-proof).
 * - Enforces minimal `read_only` vs `read_write` scopes (zero write scopes in read-only mode).
 * - Seals `userAccessToken` & `refreshToken` via Relay's AES-256-GCM `Sealer`; plaintext
 *   tokens never appear in HTTP responses, WS events, logs, or LLM context.
 */
import { randomUUID } from "node:crypto";
import {
  redactSecretPatterns,
  sanitizeConnectorAuthScopesMode,
  type ConnectorAuthScopesMode,
  type FeishuUserOAuthAttemptView,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import type { Sealer } from "./configstore.ts";

export type FeishuOAuthRegion = "feishu" | "lark";

/** Strict HTTPS host pin (zero redirects, no userinfo, port 443 only, exact host allowlist). */
export function pinFeishuHttpsHost(value: string | undefined, allowedHosts: readonly string[]): string | undefined {
  if (!value || typeof value !== "string") return undefined;
  try {
    const u = new URL(value.trim());
    if (u.protocol !== "https:" || u.username || u.password || (u.port !== "" && u.port !== "443")) return undefined;
    return allowedHosts.includes(u.hostname.toLowerCase().replace(/\.$/, "")) ? u.href : undefined;
  } catch { return undefined; }
}

const STORAGE_KEY = "assistant.feishuUserOAuthTokens";
const ATTEMPT_PREFIX = "fuo_";
const DEFAULT_TTL_MS = 5 * 60_000;
const MIN_TTL_S = 60;
const BEGIN_READY_WAIT_MS = 4_000;
export const FEISHU_OAUTH_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_S = 5;
const MIN_POLL_MS = 1_000;
const MAX_POLL_MS = 15_000;
const SLOW_DOWN_STEP_MS = 5_000;
const MAX_ATTEMPTS = 8;
const DONE_RETENTION_MS = 60_000;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_TOKEN_TTL_S = 7_200;
const MAX_ERROR_CHARS = 160;
const OAUTH_ERROR_CODE_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const DEVICE_AUTH_PATH = "/oauth/v1/device_authorization";
const TOKEN_PATH = "/open-apis/authen/v2/oauth/token";

export const FEISHU_OAUTH_AUTH_BASE: Readonly<Record<FeishuOAuthRegion, string>> = {
  feishu: "https://accounts.feishu.cn",
  lark: "https://accounts.larksuite.com",
};
export const FEISHU_OAUTH_API_BASE: Readonly<Record<FeishuOAuthRegion, string>> = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
};
export const FEISHU_OAUTH_ALLOWED_AUTH_HOSTS: readonly string[] = ["accounts.feishu.cn", "accounts.larksuite.com"];
export const FEISHU_OAUTH_ALLOWED_API_HOSTS: readonly string[] = ["open.feishu.cn", "open.larksuite.com"];
export const FEISHU_OAUTH_ALLOWED_VERIFY_HOSTS: readonly string[] = [...FEISHU_OAUTH_ALLOWED_AUTH_HOSTS, ...FEISHU_OAUTH_ALLOWED_API_HOSTS];

export const FEISHU_USER_READ_ONLY_SCOPES = [
  "offline_access",
  "contact:user.base:readonly",
  "im:chat:readonly",
  "im:message:readonly",
  "calendar:calendar:readonly",
  "docx:document:readonly",
] as const;
export const FEISHU_USER_WRITE_EXTRA_SCOPES = ["im:message:send_as_user", "calendar:calendar"] as const;
export const FEISHU_USER_READ_WRITE_SCOPES = [...FEISHU_USER_READ_ONLY_SCOPES, ...FEISHU_USER_WRITE_EXTRA_SCOPES] as const;
export const FEISHU_NO_REFRESH_TOKEN_NOTICE =
  "企业管理员未开启自动续期权限，当前个人授权到期后需重新一键扫码授权。";

export function resolveFeishuUserOAuthScopes(mode: ConnectorAuthScopesMode): readonly string[] {
  return mode === "read_write" ? FEISHU_USER_READ_WRITE_SCOPES : FEISHU_USER_READ_ONLY_SCOPES;
}

export function detectNoRefreshToken(tokenRes: { refresh_token?: string; refresh_token_expires_in?: number; scope?: string }): {
  hasRefreshToken: boolean;
  notice?: string;
} {
  const refresh = typeof tokenRes.refresh_token === "string" ? tokenRes.refresh_token.trim() : "";
  const ttl = typeof tokenRes.refresh_token_expires_in === "number" ? tokenRes.refresh_token_expires_in : undefined;
  return refresh.length > 0 && (ttl === undefined || ttl > 0)
    ? { hasRefreshToken: true }
    : { hasRefreshToken: false, notice: FEISHU_NO_REFRESH_TOKEN_NOTICE };
}

export interface FeishuAppCredentialLookup {
  connectorId: string; region: FeishuOAuthRegion; appId: string; appSecret: string; label?: string;
}

interface SealedUserTokenRecord {
  connectorId: string; region: FeishuOAuthRegion; appId: string; permissionMode: ConnectorAuthScopesMode;
  userAccessToken: string; refreshToken?: string; expiresAt: number; refreshExpiresAt?: number;
  grantedScopes: string[]; hasRefreshToken: boolean; refreshNotice?: string; accountHint?: string;
  updatedAt: number; updatedBy: string;
}

export interface FeishuUserOAuthTokenStatus {
  connectorId: string; region: FeishuOAuthRegion; permissionMode: ConnectorAuthScopesMode;
  grantedScopes: string[]; expiresAt: number; hasRefreshToken: boolean; refreshNotice?: string;
  accountHint?: string; updatedAt: number;
}

export interface FeishuUserAccessTokenResolved {
  connectorId: string; region: FeishuOAuthRegion; permissionMode: ConnectorAuthScopesMode;
  token: string; grantedScopes: string[]; expiresAt: number;
}

export interface FeishuUserOAuthDeps {
  store: Store;
  sealer: Sealer;
  resolveAppCredentials: (opts: { connectorId?: string; region?: FeishuOAuthRegion }) => FeishuAppCredentialLookup | null;
  onAuthorized?: (info: {
    connectorId: string; region: FeishuOAuthRegion; permissionMode: ConnectorAuthScopesMode;
    grantedScopes: string[]; hasRefreshToken: boolean; refreshNotice?: string; accountHint?: string; actor: string;
  }) => void | Promise<void>;
  fetchImpl?: typeof fetch;
  pollIntervalOverrideMs?: number;
  now?: () => number;
}

interface InternalOAuthAttempt extends FeishuUserOAuthAttemptView {
  actor: string; appId: string; appSecret: string; controller: AbortController; ready: Promise<void>; resolveReady: () => void;
}

interface TokenApiResponse {
  access_token?: string; refresh_token?: string; expires_in?: number; refresh_token_expires_in?: number;
  scope?: string; error?: string; error_description?: string;
}

type StoredSealedMap = Record<string, { sealed: { iv: string; tag: string; data: string }; updatedAt: number; updatedBy: string }>;

function sanitizeSafeError(err: unknown, secrets: readonly string[], fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const scrubbed = redactSecretPatterns(raw, secrets).replace(/[\r\n]+/g, " ").trim();
  if (!scrubbed || /secret|refresh_token|access_token|password/i.test(scrubbed)) return fallback;
  return scrubbed.slice(0, MAX_ERROR_CHARS);
}

function sanitizeOAuthErrorCode(raw: unknown, fallback: string): string {
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (clean && OAUTH_ERROR_CODE_RE.test(clean) && !/secret|password|bearer|sk-|cli_|^u-|^ur-/i.test(clean)) return clean;
  return fallback;
}

function parseScopes(scopeStr: unknown, fallback: readonly string[]): string[] {
  if (typeof scopeStr !== "string" || !scopeStr.trim()) return [...fallback];
  return [...new Set(scopeStr.trim().split(/\s+/).filter(Boolean))];
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error("授权已取消"));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new Error("授权已取消")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class FeishuUserOAuthManager {
  private readonly deps: FeishuUserOAuthDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly attempts = new Map<string, InternalOAuthAttempt>();
  private readonly refreshInFlight = new Map<string, Promise<{ ok: boolean; status?: FeishuUserOAuthTokenStatus; errorCode?: string; message: string }>>();

  constructor(deps: FeishuUserOAuthDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  private intervalMs(rawMs: number): number {
    return this.deps.pollIntervalOverrideMs !== undefined ? Math.max(1, this.deps.pollIntervalOverrideMs) : Math.min(Math.max(rawMs, MIN_POLL_MS), MAX_POLL_MS);
  }
  private isOpen(a: InternalOAuthAttempt): boolean {
    return a.status === "starting" || a.status === "pending" || a.status === "slow_down" || a.status === "saving";
  }
  private evict(): void {
    const now = this.now();
    for (const [id, a] of this.attempts) {
      if ((!this.isOpen(a) && now - a.createdAt > DONE_RETENTION_MS) || now > a.expiresAt + DONE_RETENTION_MS) { a.controller.abort(); this.attempts.delete(id); }
    }
    while (this.attempts.size >= MAX_ATTEMPTS) {
      const oldest = [...this.attempts.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) break;
      oldest.controller.abort(); this.attempts.delete(oldest.id);
    }
  }
  private toPublicView(a: InternalOAuthAttempt): FeishuUserOAuthAttemptView {
    return {
      id: a.id, region: a.region, permissionMode: a.permissionMode, status: a.status, instruction: a.instruction,
      createdAt: a.createdAt, expiresAt: a.expiresAt,
      ...(a.verificationUrl && a.status !== "saving" && a.status !== "connected" ? { verificationUrl: a.verificationUrl } : {}),
      ...(a.userCode && a.status !== "connected" ? { userCode: a.userCode } : {}),
      ...(a.statusText ? { statusText: a.statusText } : {}),
      ...(a.grantedScopes?.length ? { grantedScopes: [...a.grantedScopes] } : {}),
      ...(a.hasRefreshToken !== undefined ? { hasRefreshToken: a.hasRefreshToken } : {}),
      ...(a.refreshNotice ? { refreshNotice: a.refreshNotice } : {}),
      ...(a.connectorId ? { connectorId: a.connectorId } : {}), ...(a.accountHint ? { accountHint: a.accountHint } : {}),
      ...(a.error ? { error: a.error } : {}), ...(a.errorCode ? { errorCode: a.errorCode } : {}),
    };
  }
  private saveSealedRecord(rec: SealedUserTokenRecord): void {
    const map = { ...(this.deps.store.getSetting<StoredSealedMap>(STORAGE_KEY) ?? {}) };
    map[rec.connectorId] = { sealed: this.deps.sealer.seal(JSON.stringify(rec)), updatedAt: rec.updatedAt, updatedBy: rec.updatedBy };
    this.deps.store.putSetting(STORAGE_KEY, map);
  }
  private openSealedRecord(connectorId: string): SealedUserTokenRecord | null {
    const map = this.deps.store.getSetting<StoredSealedMap>(STORAGE_KEY) ?? {};
    const entry = Object.hasOwn(map, connectorId) ? map[connectorId] : undefined;
    const raw = entry?.sealed ? this.deps.sealer.open(entry.sealed) : undefined;
    if (!raw) return null;
    try {
      const p = JSON.parse(raw) as Partial<SealedUserTokenRecord>;
      return typeof p.connectorId === "string" && typeof p.userAccessToken === "string" && p.userAccessToken.trim() ? (p as SealedUserTokenRecord) : null;
    } catch { return null; }
  }
  getFirstAuthorizedConnectorId(): string | null {
    const map = this.deps.store.getSetting<StoredSealedMap>(STORAGE_KEY) ?? {};
    for (const id of Object.keys(map)) if (this.openSealedRecord(id)) return id;
    return null;
  }
  getTokenStatus(connectorId: string): FeishuUserOAuthTokenStatus | null {
    const rec = this.openSealedRecord(connectorId);
    if (!rec) return null;
    return {
      connectorId: rec.connectorId, region: rec.region, permissionMode: rec.permissionMode,
      grantedScopes: [...rec.grantedScopes], expiresAt: rec.expiresAt, hasRefreshToken: rec.hasRefreshToken,
      ...(rec.refreshNotice ? { refreshNotice: rec.refreshNotice } : {}), ...(rec.accountHint ? { accountHint: rec.accountHint } : {}), updatedAt: rec.updatedAt,
    };
  }
  revoke(connectorId: string): boolean {
    const map = this.deps.store.getSetting<StoredSealedMap>(STORAGE_KEY);
    if (!map || !Object.hasOwn(map, connectorId)) return false;
    const next = { ...map }; delete next[connectorId];
    this.deps.store.putSetting(STORAGE_KEY, next);
    return true;
  }
  start(opts: { connectorId?: string; region?: FeishuOAuthRegion; permissionMode?: ConnectorAuthScopesMode; actor?: string } = {}): FeishuUserOAuthAttemptView {
    return this.toPublicView(this.createAttempt(opts));
  }
  async startReady(opts: { connectorId?: string; region?: FeishuOAuthRegion; permissionMode?: ConnectorAuthScopesMode; actor?: string } = {}, waitMs = BEGIN_READY_WAIT_MS): Promise<FeishuUserOAuthAttemptView> {
    const attempt = this.createAttempt(opts);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([attempt.ready, new Promise<void>((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); })]); }
    finally { if (timer) clearTimeout(timer); }
    return this.toPublicView(attempt);
  }

  private createAttempt(opts: { connectorId?: string; region?: FeishuOAuthRegion; permissionMode?: ConnectorAuthScopesMode; actor?: string }): InternalOAuthAttempt {
    this.evict();
    const permissionMode = sanitizeConnectorAuthScopesMode(opts.permissionMode) ?? "read_only";
    const app = this.deps.resolveAppCredentials({ ...(opts.connectorId ? { connectorId: opts.connectorId } : {}), ...(opts.region ? { region: opts.region } : {}) });
    const region: FeishuOAuthRegion = opts.region ?? app?.region ?? "feishu";
    const createdAt = this.now();
    const id = `${ATTEMPT_PREFIX}${randomUUID().slice(0, 12)}`;
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
    const modeHint = permissionMode === "read_write" ? "读写（发送前需确认）" : "只读";
    const attempt: InternalOAuthAttempt = {
      id, region, permissionMode, status: "starting",
      instruction: `请点击「前往飞书一键授权」或用手机飞书扫码确认个人身份（${modeHint}）。`,
      statusText: "正在向飞书申请个人授权链接…",
      createdAt, expiresAt: createdAt + DEFAULT_TTL_MS,
      ...(app?.connectorId ? { connectorId: app.connectorId } : {}),
      actor: opts.actor ?? "user", appId: app?.appId ?? "", appSecret: app?.appSecret ?? "",
      controller: new AbortController(), ready, resolveReady,
    };
    this.attempts.set(id, attempt);
    if (!app) {
      this.setFailed(attempt, "missing_feishu_app", "请先一键扫码接入飞书机器人应用，再开启个人身份授权。");
      attempt.resolveReady();
      return attempt;
    }
    for (const prev of this.attempts.values()) {
      if (prev.id !== id && prev.connectorId === app.connectorId && this.isOpen(prev)) {
        prev.status = "cancelled";
        prev.statusText = "已被新的个人授权会话替代";
        prev.controller.abort();
      }
    }
    void this.runDeviceFlow(attempt);
    return attempt;
  }

  poll(id: string): FeishuUserOAuthAttemptView | null {
    const a = this.attempts.get(id);
    if (!a) return null;
    if (this.isOpen(a) && a.status !== "saving" && this.now() > a.expiresAt) { a.status = "expired"; a.errorCode = "expired_token"; a.statusText = "授权链接已过期，请刷新后重试"; a.controller.abort(); }
    return this.toPublicView(a);
  }
  cancel(id: string): FeishuUserOAuthAttemptView | null {
    const a = this.attempts.get(id);
    if (!a) return null;
    if (a.status === "saving" || a.status === "connected") return this.toPublicView(a);
    if (this.isOpen(a)) { a.status = "cancelled"; a.statusText = "已取消飞书个人授权"; }
    a.controller.abort();
    return this.toPublicView(a);
  }
  close(): void { for (const a of this.attempts.values()) a.controller.abort(); this.attempts.clear(); this.refreshInFlight.clear(); }

  private setFailed(a: InternalOAuthAttempt, code: string, msg: string): void {
    a.status = "failed"; a.errorCode = sanitizeOAuthErrorCode(code, "oauth_failed"); a.error = msg; a.statusText = msg;
  }

  private async postJson<T>(url: string, headers: Record<string, string>, body: string, signal?: AbortSignal): Promise<{ ok: boolean; status: number; data: T | null }> {
    const timeoutSig = AbortSignal.timeout(FEISHU_OAUTH_HTTP_TIMEOUT_MS);
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { accept: "application/json", ...headers },
      body,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig,
    });
    const data = (await res.json().catch(() => null)) as T | null;
    return { ok: res.ok, status: res.status, data };
  }

  private async runDeviceFlow(attempt: InternalOAuthAttempt): Promise<void> {
    const scopes = resolveFeishuUserOAuthScopes(attempt.permissionMode);
    const authUrl = pinFeishuHttpsHost(`${FEISHU_OAUTH_AUTH_BASE[attempt.region]}${DEVICE_AUTH_PATH}`, FEISHU_OAUTH_ALLOWED_AUTH_HOSTS);
    const tokenUrl = pinFeishuHttpsHost(`${FEISHU_OAUTH_API_BASE[attempt.region]}${TOKEN_PATH}`, FEISHU_OAUTH_ALLOWED_API_HOSTS);
    if (!authUrl || !tokenUrl) { this.setFailed(attempt, "untrusted_host", "飞书授权地址未通过域名安全校验"); attempt.resolveReady(); return; }
    const secretsToScrub = [attempt.appSecret];
    try {
      const basic = Buffer.from(`${attempt.appId}:${attempt.appSecret}`, "utf8").toString("base64");
      const begin = await this.postJson<{
        device_code?: string; user_code?: string; verification_uri?: string; verification_uri_complete?: string;
        expires_in?: number; interval?: number; error?: string; error_description?: string;
      }>(authUrl, { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` },
        new URLSearchParams({ client_id: attempt.appId, scope: scopes.join(" ") }).toString(), attempt.controller.signal);
      if (!begin.ok || !begin.data || begin.data.error || !begin.data.device_code) {
        this.setFailed(attempt, begin.data?.error || `http_${begin.status}`, sanitizeSafeError(begin.data?.error_description, secretsToScrub, "飞书未返回有效的个人授权请求"));
        return;
      }
      const pinnedVerify = pinFeishuHttpsHost(begin.data.verification_uri_complete || begin.data.verification_uri, FEISHU_OAUTH_ALLOWED_VERIFY_HOSTS);
      if (!pinnedVerify) { this.setFailed(attempt, "invalid_verification_url", "飞书返回的授权链接不在官方安全域名白名单中，已拦截"); return; }
      attempt.verificationUrl = pinnedVerify;
      if (typeof begin.data.user_code === "string" && begin.data.user_code.trim()) attempt.userCode = begin.data.user_code.trim();
      attempt.status = "pending";
      attempt.statusText = "等待在飞书中确认个人授权…";
      attempt.expiresAt = this.now() + Math.max(MIN_TTL_S, Number(begin.data.expires_in ?? DEFAULT_TTL_MS / 1000)) * 1000;
      attempt.resolveReady();

      let pollMs = this.intervalMs(Number(begin.data.interval ?? DEFAULT_POLL_S) * 1000);
      while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
        await sleepAbortable(pollMs, attempt.controller.signal);
        const poll = await this.postJson<TokenApiResponse>(tokenUrl, { "content-type": "application/json" },
          JSON.stringify({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: begin.data.device_code, client_id: attempt.appId, client_secret: attempt.appSecret }),
          attempt.controller.signal);
        if (!poll.data) { this.setFailed(attempt, "invalid_response", "飞书授权轮询返回了无法解析的数据"); return; }
        const cleanAccess = typeof poll.data.access_token === "string" ? poll.data.access_token.trim() : "";
        if (cleanAccess.length > 0) {
          secretsToScrub.push(cleanAccess);
          if (poll.data.refresh_token) secretsToScrub.push(poll.data.refresh_token);
          attempt.status = "saving"; attempt.verificationUrl = undefined; attempt.statusText = "授权已确认，正在加密保存令牌…";
          const refreshDiag = detectNoRefreshToken(poll.data);
          const grantedScopes = parseScopes(poll.data.scope, scopes);
          const now = this.now();
          const connectorId = attempt.connectorId ?? `feishu_user_${attempt.appId}`;
          const rec: SealedUserTokenRecord = {
            connectorId, region: attempt.region, appId: attempt.appId, permissionMode: attempt.permissionMode,
            userAccessToken: cleanAccess,
            ...(poll.data.refresh_token?.trim() ? { refreshToken: poll.data.refresh_token.trim() } : {}),
            expiresAt: now + Math.max(MIN_TTL_S, Number(poll.data.expires_in ?? DEFAULT_TOKEN_TTL_S)) * 1000,
            ...(typeof poll.data.refresh_token_expires_in === "number" && poll.data.refresh_token_expires_in > 0 ? { refreshExpiresAt: now + poll.data.refresh_token_expires_in * 1000 } : {}),
            grantedScopes, hasRefreshToken: refreshDiag.hasRefreshToken,
            ...(refreshDiag.notice ? { refreshNotice: refreshDiag.notice } : {}),
            accountHint: `${attempt.region === "lark" ? "Lark" : "飞书"}个人授权（${attempt.permissionMode === "read_write" ? "读写" : "只读"}）`,
            updatedAt: now, updatedBy: attempt.actor,
          };
          this.saveSealedRecord(rec);
          await this.deps.onAuthorized?.({
            connectorId, region: rec.region, permissionMode: rec.permissionMode, grantedScopes: rec.grantedScopes,
            hasRefreshToken: rec.hasRefreshToken, ...(rec.refreshNotice ? { refreshNotice: rec.refreshNotice } : {}),
            ...(rec.accountHint ? { accountHint: rec.accountHint } : {}), actor: attempt.actor,
          });
          attempt.connectorId = connectorId; attempt.grantedScopes = grantedScopes; attempt.hasRefreshToken = refreshDiag.hasRefreshToken;
          if (refreshDiag.notice) attempt.refreshNotice = refreshDiag.notice;
          attempt.accountHint = rec.accountHint; attempt.status = "connected";
          attempt.statusText = refreshDiag.hasRefreshToken ? "飞书个人身份已授权" : "飞书个人身份已授权（未开启自动续期）";
          return;
        }
        if (poll.data.access_token !== undefined && cleanAccess.length === 0) {
          this.setFailed(attempt, "empty_access_token", "飞书返回了无效的空白授权令牌，请重新授权");
          return;
        }
        if (poll.data.error === "authorization_pending") { attempt.status = "pending"; continue; }
        if (poll.data.error === "slow_down") { attempt.status = "slow_down"; attempt.statusText = "正在等待飞书确认…"; pollMs = this.intervalMs(pollMs + SLOW_DOWN_STEP_MS); continue; }
        if (poll.data.error === "expired_token") { attempt.status = "expired"; attempt.errorCode = "expired_token"; attempt.statusText = "授权链接已过期，请刷新后重试"; return; }
        if (poll.data.error === "access_denied") { this.setFailed(attempt, "access_denied", "你在飞书中取消或拒绝了此次授权"); return; }
        this.setFailed(attempt, poll.data.error || `http_${poll.status}`, sanitizeSafeError(poll.data.error_description, secretsToScrub, "飞书个人授权失败，请刷新重试"));
        return;
      }
      if (!attempt.controller.signal.aborted) { attempt.status = "expired"; attempt.errorCode = "expired_token"; attempt.statusText = "授权链接已过期，请刷新后重试"; }
    } catch (err) {
      if (attempt.controller.signal.aborted || attempt.status === "cancelled" || attempt.status === "expired") return;
      this.setFailed(attempt, "network_error", sanitizeSafeError(err, secretsToScrub, "请求飞书授权服务失败，请稍后重试"));
    } finally {
      attempt.resolveReady();
    }
  }

  async refreshUserToken(connectorId: string, opts: { force?: boolean } = {}): Promise<{ ok: boolean; status?: FeishuUserOAuthTokenStatus; errorCode?: string; message: string }> {
    const existing = this.refreshInFlight.get(connectorId);
    if (existing) return existing;
    const task = this.doRefreshUserToken(connectorId, opts).finally(() => {
      if (this.refreshInFlight.get(connectorId) === task) this.refreshInFlight.delete(connectorId);
    });
    this.refreshInFlight.set(connectorId, task);
    return task;
  }

  private async doRefreshUserToken(connectorId: string, opts: { force?: boolean }): Promise<{ ok: boolean; status?: FeishuUserOAuthTokenStatus; errorCode?: string; message: string }> {
    const rec = this.openSealedRecord(connectorId);
    if (!rec) return { ok: false, errorCode: "not_authorized", message: "尚未完成飞书个人身份授权。" };
    if (!opts.force && this.now() < rec.expiresAt - TOKEN_REFRESH_MARGIN_MS) return { ok: true, status: this.getTokenStatus(connectorId)!, message: "个人授权令牌仍在有效期内" };
    if (!rec.refreshToken) return { ok: false, errorCode: "no_refresh_token", message: rec.refreshNotice || FEISHU_NO_REFRESH_TOKEN_NOTICE };
    const app = this.deps.resolveAppCredentials({ connectorId, region: rec.region });
    if (!app) return { ok: false, errorCode: "missing_feishu_app", message: "未找到对应的飞书应用凭据，无法刷新个人令牌。" };
    const tokenUrl = pinFeishuHttpsHost(`${FEISHU_OAUTH_API_BASE[rec.region]}${TOKEN_PATH}`, FEISHU_OAUTH_ALLOWED_API_HOSTS);
    if (!tokenUrl) return { ok: false, errorCode: "untrusted_host", message: "飞书刷新地址未通过域名安全校验。" };

    const secretsToScrub = [app.appSecret, rec.refreshToken, rec.userAccessToken];
    let res: { ok: boolean; status: number; data: TokenApiResponse | null };
    try {
      res = await this.postJson<TokenApiResponse>(tokenUrl, { "content-type": "application/json" },
        JSON.stringify({ grant_type: "refresh_token", refresh_token: rec.refreshToken, client_id: app.appId, client_secret: app.appSecret }));
    } catch (err) {
      return { ok: false, errorCode: "network_error", message: sanitizeSafeError(err, secretsToScrub, "刷新飞书个人授权令牌网络异常，请稍后重试") };
    }
    const cleanAccess = typeof res.data?.access_token === "string" ? res.data.access_token.trim() : "";
    if (!res.ok || !cleanAccess) {
      return {
        ok: false,
        errorCode: sanitizeOAuthErrorCode(res.data?.error, res.ok ? "empty_access_token" : `http_${res.status}`),
        message: sanitizeSafeError(res.data?.error_description, secretsToScrub, "刷新飞书个人授权令牌失败，请重新一键授权"),
      };
    }
    const now = this.now();
    const nextRefresh = res.data?.refresh_token?.trim() || rec.refreshToken;
    const refreshDiag = detectNoRefreshToken({ ...res.data, refresh_token: nextRefresh });
    this.saveSealedRecord({
      ...rec, userAccessToken: cleanAccess, ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
      expiresAt: now + Math.max(MIN_TTL_S, Number(res.data?.expires_in ?? DEFAULT_TOKEN_TTL_S)) * 1000,
      ...(typeof res.data?.refresh_token_expires_in === "number" && res.data.refresh_token_expires_in > 0 ? { refreshExpiresAt: now + res.data.refresh_token_expires_in * 1000 } : rec.refreshExpiresAt ? { refreshExpiresAt: rec.refreshExpiresAt } : {}),
      grantedScopes: parseScopes(res.data?.scope, rec.grantedScopes), hasRefreshToken: refreshDiag.hasRefreshToken,
      ...(refreshDiag.notice ? { refreshNotice: refreshDiag.notice } : {}), updatedAt: now,
    });
    return { ok: true, status: this.getTokenStatus(connectorId)!, message: "个人授权令牌已自动刷新" };
  }

  /** Server-only helper returning a fresh plaintext user_access_token; NEVER serialize to clients or LLM. */
  async getValidUserAccessToken(connectorId: string): Promise<FeishuUserAccessTokenResolved | null> {
    let rec = this.openSealedRecord(connectorId);
    if (!rec) return null;
    if (this.now() >= rec.expiresAt - TOKEN_REFRESH_MARGIN_MS) {
      const refreshed = await this.refreshUserToken(connectorId, { force: true });
      if (!refreshed.ok) return null;
      rec = this.openSealedRecord(connectorId);
      if (!rec) return null;
    }
    return { connectorId: rec.connectorId, region: rec.region, permissionMode: rec.permissionMode, token: rec.userAccessToken, grantedScopes: [...rec.grantedScopes], expiresAt: rec.expiresAt };
  }
}
