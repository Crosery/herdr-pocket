/**
 * Zero-Friction Quick-Auth Manager for ALL non-IM Connectors:
 * - GitHub RFC 8628 OAuth Device Flow (pinned HTTPS, `redirect: "error"`, bounded poller,
 *   `/user` verify, AES-256-GCM vault seal, `connector_ready` auto-resume, honest fallback link)
 * - Managed Webhook 1-Click Provisioning (`whsec_<32hex>` sealed in vault + `connector_ready`)
 * - Delegates RSS / Custom API / Provider Preset auto-discovery to `connectorDiscover.ts`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import {
  GITHUB_DEVICE_VERIFY_URL,
  GITHUB_FINE_GRAINED_TOKEN_URL,
  getConnectorQuickAuthMeta,
  maskSecretPreview,
  redactSecretPatterns,
  resolveDefaultConnectorQuickAuthMode,
  sanitizeConnectorQuickAuthUrl,
  sanitizeDeviceUserCode,
  type AssistantConnectorConfig,
  type AssistantConnectorKind,
  type ConnectorDiscoverResult,
  type ConnectorQuickAuthAttemptView,
  type ConnectorSetupConfiguredVia,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import type { ConfigStore } from "./configstore.ts";
import { RSS_DISCOVER_MAX_HTML_BYTES, RSS_DISCOVER_TIMEOUT_MS, runConnectorDiscovery } from "./connectorDiscover.ts";
import type { ConnectorSetupFlow } from "./connectorSetupFlow.ts";
import type { EventHooksStore } from "./eventHooks.ts";
import type { LookupFn } from "./publicWeb.ts";

export { RSS_DISCOVER_MAX_HTML_BYTES, RSS_DISCOVER_TIMEOUT_MS };
export const GITHUB_DEVICE_FLOW_DEFAULT_INTERVAL_MS = 5_000;
export const GITHUB_DEVICE_FLOW_MAX_POLL_MS = 900_000;
export const MAX_ACTIVE_QUICK_AUTH_ATTEMPTS = 32;

const GITHUB_DEVICE_FLOW_MIN_POLL_MS = 1_000;
const GITHUB_DEVICE_FLOW_MAX_POLL_STEP_MS = 15_000;
const GITHUB_DEVICE_FLOW_SLOW_DOWN_STEP_MS = 5_000;
const GITHUB_DEVICE_FLOW_DEFAULT_TTL_S = 900;
const GITHUB_DEVICE_FLOW_MIN_TTL_S = 60;
const GITHUB_DEVICE_FLOW_HTTP_TIMEOUT_MS = 15_000;
const GITHUB_DEVICE_FLOW_PREWARM_WAIT_MS = 3_500;
const QUICK_AUTH_DONE_RETENTION_MS = 60_000;
const MANAGED_WEBHOOK_SECRET_BYTES = 16;
const MANAGED_WEBHOOK_ID_BYTES = 5;
const MAX_ERROR_CHARS = 180;
const DEFAULT_PUBLIC_RELAY_ORIGIN = "https://pocket.example.com";
const ATTEMPT_PREFIX = "cqa_";
const GITHUB_OAUTH_CLIENT_ID_SETTING_KEY = "assistant.githubOAuthClientId";
const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_API_URL = "https://api.github.com/user";
const GITHUB_API_HOSTS = ["api.github.com"] as const;
const GITHUB_WEB_HOSTS = ["github.com"] as const;
const HTTPS_PORT = "443";
const ERROR_CODE_RE = /^[a-zA-Z0-9_.-]{1,64}$/;

export interface ConnectorQuickAuthPrewarmResult {
  attemptId?: string;
  actionLabel?: string;
  url?: string;
  userCode?: string;
  expiresAt?: number;
}

export interface ConnectorQuickAuthDeps {
  store: Store;
  config: ConfigStore;
  connectorSetupFlow: ConnectorSetupFlow;
  eventHooks?: EventHooksStore;
  onConfigMutated: (by: string, reason: string) => void;
  githubClientId?: string;
  fetchImpl?: typeof fetch;
  lookup?: LookupFn;
  pollIntervalOverrideMs?: number;
  now?: () => number;
}

interface InternalQuickAuthAttempt extends ConnectorQuickAuthAttemptView {
  actor: string;
  setupId?: string;
  controller: AbortController;
  ready: Promise<void>;
  resolveReady: () => void;
}

interface GithubDeviceCodeResponse {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
  expires_in?: number;
  interval?: number;
  error?: string;
  error_description?: string;
}

interface GithubTokenResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

function pinExactHttpsHost(raw: string | undefined, allowedHosts: readonly string[]): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" || u.username || u.password || (u.port !== "" && u.port !== HTTPS_PORT)) return undefined;
    return allowedHosts.includes(u.hostname.toLowerCase().replace(/\.$/, "")) ? u.href : undefined;
  } catch { return undefined; }
}

function sanitizeErrorCode(raw: unknown, fallback: string): string {
  const clean = typeof raw === "string" ? raw.trim() : "";
  return clean && ERROR_CODE_RE.test(clean) && !/secret|token|password|bearer|gh[pousr]_/i.test(clean) ? clean : fallback;
}

function sanitizeSafeError(err: unknown, secrets: readonly string[], fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const clean = redactSecretPatterns(raw, secrets).replace(/[\r\n]+/g, " ").trim();
  return clean ? clean.slice(0, MAX_ERROR_CHARS) : fallback;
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

export class ConnectorQuickAuthManager {
  private readonly deps: ConnectorQuickAuthDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly lookup: LookupFn;
  private readonly now: () => number;
  private readonly attempts = new Map<string, InternalQuickAuthAttempt>();

  constructor(deps: ConnectorQuickAuthDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.lookup = deps.lookup ?? ((host) => dns.lookup(host, { all: true }));
    this.now = deps.now ?? Date.now;
  }

  private resolveGithubClientId(): string | undefined {
    const direct = this.deps.githubClientId?.trim();
    if (direct) return direct;
    const fromEnv = process.env.POCKET_GITHUB_OAUTH_CLIENT_ID?.trim();
    if (fromEnv) return fromEnv;
    const fromStore = this.deps.store.getSetting<string>(GITHUB_OAUTH_CLIENT_ID_SETTING_KEY);
    return typeof fromStore === "string" && fromStore.trim() ? fromStore.trim() : undefined;
  }

  private pollStepMs(rawMs: number): number {
    if (this.deps.pollIntervalOverrideMs !== undefined) return Math.max(1, this.deps.pollIntervalOverrideMs);
    return Math.min(Math.max(rawMs, GITHUB_DEVICE_FLOW_MIN_POLL_MS), GITHUB_DEVICE_FLOW_MAX_POLL_STEP_MS);
  }

  private isOpen(a: InternalQuickAuthAttempt): boolean {
    return a.status === "starting" || a.status === "pending" || a.status === "slow_down" || a.status === "saving";
  }

  private isAbortedOrClosed(a: InternalQuickAuthAttempt): boolean {
    return a.controller.signal.aborted || !this.isOpen(a);
  }

  private evict(): void {
    const now = this.now();
    for (const [id, a] of this.attempts) {
      if ((!this.isOpen(a) && now - a.createdAt > QUICK_AUTH_DONE_RETENTION_MS) || now > a.expiresAt + QUICK_AUTH_DONE_RETENTION_MS) {
        a.controller.abort();
        this.attempts.delete(id);
      }
    }
    while (this.attempts.size >= MAX_ACTIVE_QUICK_AUTH_ATTEMPTS) {
      const oldest = [...this.attempts.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) break;
      oldest.controller.abort();
      this.attempts.delete(oldest.id);
    }
  }

  private toPublicView(a: InternalQuickAuthAttempt): ConnectorQuickAuthAttemptView {
    return {
      id: a.id, connectorKind: a.connectorKind, mode: a.mode, status: a.status, instruction: a.instruction,
      createdAt: a.createdAt, expiresAt: a.expiresAt,
      ...(a.actionLabel ? { actionLabel: a.actionLabel } : {}),
      ...(a.verificationUrl && a.status !== "saving" && a.status !== "connected" ? { verificationUrl: a.verificationUrl } : {}),
      ...(a.userCode && a.status !== "connected" ? { userCode: a.userCode } : {}),
      ...(a.statusText ? { statusText: a.statusText } : {}),
      ...(a.connectorId ? { connectorId: a.connectorId } : {}),
      ...(a.connectorLabel ? { connectorLabel: a.connectorLabel } : {}),
      ...(a.accountHint ? { accountHint: a.accountHint } : {}),
      ...(a.webhookUrl ? { webhookUrl: a.webhookUrl } : {}),
      ...(a.maskedSecretHint ? { maskedSecretHint: a.maskedSecretHint } : {}),
      ...(a.discoveredFeedUrl ? { discoveredFeedUrl: a.discoveredFeedUrl } : {}),
      ...(a.discoveredTitle ? { discoveredTitle: a.discoveredTitle } : {}),
      ...(a.presetId ? { presetId: a.presetId } : {}),
      ...(a.error ? { error: a.error } : {}),
      ...(a.errorCode ? { errorCode: a.errorCode } : {}),
    };
  }

  private persistConnectorAtomically(opts: {
    kind: AssistantConnectorKind; label: string; endpoint?: string; accountHint?: string; note?: string;
    lastTestMessage: string; secrets?: Record<string, string>; actor: string;
    configuredVia: ConnectorSetupConfiguredVia; targetSetupId?: string; sourceAttemptId?: string; matchByEndpoint?: boolean;
  }): AssistantConnectorConfig {
    const eff = this.deps.config.effective();
    const existing = eff.connectors ?? [];
    const matchIdx = existing.findIndex(
      (c) => c.kind === opts.kind && (!opts.matchByEndpoint || !opts.endpoint || c.endpoint === opts.endpoint),
    );
    const connectorId =
      (matchIdx >= 0 ? existing[matchIdx]!.id : undefined) ??
      `conn_${opts.kind}_${randomBytes(MANAGED_WEBHOOK_ID_BYTES).toString("hex")}`;
    const prevGeneric = this.deps.config.openGenericConnectorSecret(connectorId);
    const secretValues = Object.values(opts.secrets ?? {}).filter((v) => v.length > 0);
    const now = this.now();
    const nextConnector: AssistantConnectorConfig = {
      id: connectorId, kind: opts.kind, role: "subscription", label: opts.label.trim().slice(0, 64) || opts.kind, enabled: true,
      ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
      ...(opts.accountHint ? { accountHint: redactSecretPatterns(opts.accountHint, secretValues).slice(0, 120) } : {}),
      ...(opts.note ? { note: redactSecretPatterns(opts.note, secretValues).slice(0, 240) } : {}),
      lastTestedAt: now, lastTestOk: true, lastTestMessage: redactSecretPatterns(opts.lastTestMessage, secretValues).slice(0, 240),
    };
    const nextConnectors =
      matchIdx >= 0 ? existing.map((c, idx) => (idx === matchIdx ? nextConnector : c)) : [...existing, nextConnector];

    let wroteSecret = false;
    this.deps.connectorSetupFlow.beginExternalConnect(connectorId);
    try {
      if (opts.secrets && secretValues.length > 0) {
        this.deps.config.sealGenericConnectorSecret(connectorId, opts.kind, opts.secrets, opts.actor);
        wroteSecret = true;
      }
      const said = this.deps.config.apply({ rev: eff.view.rev, connectors: nextConnectors }, opts.actor);
      this.deps.onConfigMutated(opts.actor, `quick auth (${opts.kind}): ${said}`);
    } catch (err) {
      if (wroteSecret) {
        this.deps.config.deleteConnectorSecret(connectorId);
        if (prevGeneric) this.deps.config.sealGenericConnectorSecret(connectorId, prevGeneric.kind, prevGeneric.secrets, opts.actor);
      }
      throw err;
    } finally {
      this.deps.connectorSetupFlow.endExternalConnect(connectorId);
    }

    this.deps.connectorSetupFlow.notifyExternalConnectorReady(opts.kind, connectorId, nextConnector.label, {
      configuredVia: opts.configuredVia,
      ...(opts.targetSetupId ? { targetSetupId: opts.targetSetupId } : {}),
      ...(nextConnector.accountHint ? { accountHint: nextConnector.accountHint } : {}),
      ...(opts.sourceAttemptId ? { sourceAttemptId: opts.sourceAttemptId } : {}),
    });
    return nextConnector;
  }

  /** Pre-warms frame-0 quick-auth metadata for non-IM cards in `connectorSetupFlow.requestSetupReady`. */
  async prewarmCard(kind: AssistantConnectorKind, actor: string, waitMs = GITHUB_DEVICE_FLOW_PREWARM_WAIT_MS): Promise<ConnectorQuickAuthPrewarmResult | null> {
    if (kind === "github") {
      const view = await this.startGithubDeviceFlowReady({ actor, source: "inline_card" }, waitMs);
      if (view.status === "pending" && view.verificationUrl && view.userCode) {
        return { attemptId: view.id, actionLabel: view.actionLabel ?? "前往 GitHub 一键授权", url: view.verificationUrl, userCode: view.userCode, expiresAt: view.expiresAt };
      }
      if (view.status === "fallback_link" && view.verificationUrl) {
        return { actionLabel: view.actionLabel ?? "前往 GitHub 创建令牌", url: view.verificationUrl };
      }
      // Prevent orphaned background Device Flow poller if bounded pre-warm timed out while still starting.
      if (view.status === "starting") this.cancel(view.id);
      return null;
    }
    const meta = getConnectorQuickAuthMeta(kind);
    return { actionLabel: meta.quickAuthActionLabel, ...(meta.quickAuthUrl ? { url: meta.quickAuthUrl } : {}) };
  }

  async startQuickAuth(opts: {
    connectorKind: AssistantConnectorKind; actor: string; setupId?: string; label?: string;
    source?: "inline_card" | "settings"; baseOrigin?: string;
  }): Promise<ConnectorQuickAuthAttemptView> {
    if (opts.connectorKind === "github") {
      return this.startGithubDeviceFlowReady({ actor: opts.actor, setupId: opts.setupId, source: opts.source });
    }
    if (opts.connectorKind === "webhook") {
      return this.provisionManagedWebhook({ actor: opts.actor, setupId: opts.setupId, label: opts.label, source: opts.source, baseOrigin: opts.baseOrigin });
    }
    const meta = getConnectorQuickAuthMeta(opts.connectorKind);
    const createdAt = this.now();
    return {
      id: `${ATTEMPT_PREFIX}${randomUUID().slice(0, 12)}`, connectorKind: opts.connectorKind,
      mode: resolveDefaultConnectorQuickAuthMode(opts.connectorKind), status: "fallback_link",
      actionLabel: meta.quickAuthActionLabel, ...(meta.quickAuthUrl ? { verificationUrl: meta.quickAuthUrl } : {}),
      instruction: `请点击「${meta.quickAuthActionLabel}」完成快速接入。`, statusText: "已准备好一键接入入口",
      createdAt, expiresAt: createdAt + GITHUB_DEVICE_FLOW_MAX_POLL_MS,
    };
  }

  async startGithubDeviceFlowReady(
    opts: { actor: string; setupId?: string; source?: "inline_card" | "settings" },
    waitMs = GITHUB_DEVICE_FLOW_PREWARM_WAIT_MS,
  ): Promise<ConnectorQuickAuthAttemptView> {
    this.evict();
    const createdAt = this.now();
    const id = `${ATTEMPT_PREFIX}${randomUUID().slice(0, 12)}`;
    const clientId = this.resolveGithubClientId();
    if (!clientId) {
      return {
        id, connectorKind: "github", mode: "device_flow", status: "fallback_link",
        actionLabel: "前往 GitHub 创建令牌", verificationUrl: GITHUB_FINE_GRAINED_TOKEN_URL,
        instruction: "当前自建中继尚未绑定 GitHub OAuth Client ID，请点下方按钮一键打开 GitHub 官方令牌页，创建后粘贴即通。",
        statusText: "已为你准备好 GitHub 一键创建令牌链接", createdAt, expiresAt: createdAt + GITHUB_DEVICE_FLOW_MAX_POLL_MS,
      };
    }

    // Single-flight replacement: supersede any prior open non-saving GitHub Device Flow attempt.
    for (const prev of this.attempts.values()) {
      if (prev.connectorKind === "github" && this.isOpen(prev) && prev.status !== "saving") {
        prev.status = "cancelled";
        prev.statusText = "已被新的 GitHub 授权会话替代";
        prev.controller.abort();
      }
    }

    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
    const attempt: InternalQuickAuthAttempt = {
      id, connectorKind: "github", mode: "device_flow", status: "starting",
      actionLabel: "前往 GitHub 一键授权", instruction: "点击下方按钮前往 GitHub 输入授权码，确认后系统会自动完成接入。",
      statusText: "正在向 GitHub 申请一键授权码…", createdAt, expiresAt: createdAt + GITHUB_DEVICE_FLOW_MAX_POLL_MS,
      actor: opts.source === "inline_card" ? "inline_card" : opts.actor,
      ...(opts.setupId ? { setupId: opts.setupId } : {}),
      controller: new AbortController(), ready, resolveReady,
    };
    this.attempts.set(id, attempt);
    void this.runGithubDeviceFlow(attempt, clientId);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([attempt.ready, new Promise<void>((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return this.toPublicView(attempt);
  }

  private async runGithubDeviceFlow(attempt: InternalQuickAuthAttempt, clientId: string): Promise<void> {
    const deviceCodeUrl = pinExactHttpsHost(GITHUB_DEVICE_CODE_URL, GITHUB_WEB_HOSTS);
    const tokenUrl = pinExactHttpsHost(GITHUB_ACCESS_TOKEN_URL, GITHUB_WEB_HOSTS);
    const userUrl = pinExactHttpsHost(GITHUB_USER_API_URL, GITHUB_API_HOSTS);
    if (!deviceCodeUrl || !tokenUrl || !userUrl) {
      attempt.status = "failed"; attempt.errorCode = "untrusted_host";
      attempt.error = "GitHub 官方授权地址校验失败"; attempt.statusText = attempt.error; attempt.resolveReady();
      return;
    }

    const secretBag: string[] = [];
    const postForm = async <T>(url: string, params: Record<string, string>): Promise<{ ok: boolean; status: number; data: T | null }> => {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Herdr-Pocket" },
        body: new URLSearchParams(params).toString(),
        redirect: "error",
        signal: AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(GITHUB_DEVICE_FLOW_HTTP_TIMEOUT_MS)]),
      });
      return { ok: res.ok, status: res.status, data: (await res.json().catch(() => null)) as T | null };
    };

    try {
      const begin = await postForm<GithubDeviceCodeResponse>(deviceCodeUrl, { client_id: clientId, scope: "read:user repo" });
      if (this.isAbortedOrClosed(attempt)) return;
      if (!begin.ok || !begin.data || begin.data.error || !begin.data.device_code) {
        attempt.status = "failed"; attempt.errorCode = sanitizeErrorCode(begin.data?.error, `http_${begin.status}`);
        attempt.error = sanitizeSafeError(begin.data?.error_description, secretBag, "无法向 GitHub 申请授权码，请稍后重试");
        attempt.statusText = attempt.error;
        return;
      }

      const safeVerifyUrl = sanitizeConnectorQuickAuthUrl(begin.data.verification_uri || GITHUB_DEVICE_VERIFY_URL, "github");
      const cleanUserCode = sanitizeDeviceUserCode(begin.data.user_code);
      if (!safeVerifyUrl || !cleanUserCode) {
        attempt.status = "failed"; attempt.errorCode = "invalid_verification_url";
        attempt.error = "GitHub 返回的授权链接或授权码未通过安全校验，已拦截"; attempt.statusText = attempt.error;
        return;
      }

      const ttlS = Math.min(
        Math.max(GITHUB_DEVICE_FLOW_MIN_TTL_S, Number(begin.data.expires_in ?? GITHUB_DEVICE_FLOW_DEFAULT_TTL_S)),
        Math.floor(GITHUB_DEVICE_FLOW_MAX_POLL_MS / 1_000),
      );
      attempt.verificationUrl = safeVerifyUrl; attempt.userCode = cleanUserCode;
      attempt.status = "pending"; attempt.statusText = "正在等待 GitHub 授权确认…";
      attempt.expiresAt = Math.min(this.now() + ttlS * 1_000, attempt.createdAt + GITHUB_DEVICE_FLOW_MAX_POLL_MS);
      attempt.resolveReady();

      let pollMs = this.pollStepMs(Number(begin.data.interval ?? GITHUB_DEVICE_FLOW_DEFAULT_INTERVAL_MS / 1_000) * 1_000);
      while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
        await sleepAbortable(pollMs, attempt.controller.signal);
        const polled = await postForm<GithubTokenResponse>(tokenUrl, {
          client_id: clientId, device_code: begin.data.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        });
        if (this.isAbortedOrClosed(attempt)) return;
        if (!polled.data) {
          attempt.status = "failed"; attempt.errorCode = "invalid_response";
          attempt.error = "GitHub 授权轮询返回了无法解析的数据"; attempt.statusText = attempt.error;
          return;
        }
        const cleanAccess = typeof polled.data.access_token === "string" ? polled.data.access_token.trim() : "";
        if (cleanAccess.length > 0) {
          secretBag.push(cleanAccess);
          attempt.status = "saving"; attempt.verificationUrl = undefined; attempt.statusText = "已收到授权，正在核验 GitHub 账号并加密保存…";
          const userRes = await this.fetchImpl(userUrl, {
            method: "GET", redirect: "error",
            headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${cleanAccess}`, "User-Agent": "Herdr-Pocket" },
            signal: AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(GITHUB_DEVICE_FLOW_HTTP_TIMEOUT_MS)]),
          });
          const userJson = (await userRes.json().catch(() => null)) as { login?: string } | null;
          if (!userRes.ok) {
            attempt.status = "failed"; attempt.errorCode = `github_user_http_${userRes.status}`;
            attempt.error = "GitHub 令牌账号核验未通过，请重新授权"; attempt.statusText = attempt.error;
            return;
          }
          const login = typeof userJson?.login === "string" && userJson.login.trim() ? userJson.login.trim().slice(0, 64) : undefined;
          const accountHint = login ? `@${login}` : (maskSecretPreview(cleanAccess) ?? "GitHub");
          const saved = this.persistConnectorAtomically({
            kind: "github", label: login ? `GitHub (${login})` : "GitHub", endpoint: "https://api.github.com", accountHint,
            note: "GitHub OAuth 一键授权 · 加密保险库保存", lastTestMessage: "GitHub 一键授权校验通过",
            secrets: { token: cleanAccess }, actor: attempt.actor,
            configuredVia: attempt.actor === "inline_card" ? "inline_card" : "settings",
            ...(attempt.setupId ? { targetSetupId: attempt.setupId } : {}), sourceAttemptId: attempt.id,
          });
          attempt.connectorId = saved.id; attempt.connectorLabel = saved.label; attempt.accountHint = saved.accountHint;
          attempt.status = "connected"; attempt.statusText = "GitHub 已一键授权并自动恢复任务";
          return;
        }
        if (polled.data.access_token !== undefined && cleanAccess.length === 0) {
          attempt.status = "failed"; attempt.errorCode = "empty_access_token";
          attempt.error = "GitHub 返回了无效的空白授权令牌"; attempt.statusText = attempt.error;
          return;
        }
        if (polled.data.error === "authorization_pending") { attempt.status = "pending"; continue; }
        if (polled.data.error === "slow_down") {
          attempt.status = "slow_down"; attempt.statusText = "正在等待 GitHub 授权确认…";
          pollMs = this.pollStepMs(pollMs + GITHUB_DEVICE_FLOW_SLOW_DOWN_STEP_MS);
          continue;
        }
        if (polled.data.error === "expired_token") {
          attempt.status = "expired"; attempt.errorCode = "expired_token"; attempt.statusText = "授权码已过期，请点击刷新授权码重试";
          return;
        }
        if (polled.data.error === "access_denied") {
          attempt.status = "failed"; attempt.errorCode = "access_denied";
          attempt.error = "你在 GitHub 中取消了本次授权"; attempt.statusText = attempt.error;
          return;
        }
        attempt.status = "failed"; attempt.errorCode = sanitizeErrorCode(polled.data.error, `http_${polled.status}`);
        attempt.error = sanitizeSafeError(polled.data.error_description, secretBag, "GitHub 一键授权失败，请刷新重试");
        attempt.statusText = attempt.error;
        return;
      }

      if (!attempt.controller.signal.aborted) {
        attempt.status = "expired"; attempt.errorCode = "expired_token"; attempt.statusText = "授权码已过期，请点击刷新授权码重试";
      }
    } catch (err) {
      if (attempt.controller.signal.aborted || attempt.status === "cancelled" || attempt.status === "expired") return;
      attempt.status = "failed"; attempt.errorCode = "network_error";
      attempt.error = sanitizeSafeError(err, secretBag, "连接 GitHub 授权服务失败，请稍后重试"); attempt.statusText = attempt.error;
    } finally {
      attempt.resolveReady();
    }
  }

  /** 1-click managed Webhook provisioning: creates real HMAC-SHA256 public webhook in EventHooksStore, seals in vault, emits `connector_ready`. */
  provisionManagedWebhook(opts: {
    actor: string; setupId?: string; label?: string; source?: "inline_card" | "settings"; baseOrigin?: string;
  }): ConnectorQuickAuthAttemptView {
    const now = this.now();
    const attemptId = `${ATTEMPT_PREFIX}${randomUUID().slice(0, 12)}`;
    const label = opts.label?.trim().slice(0, 64) || "托管 Webhook 接收地址";
    const origin = (opts.baseOrigin?.trim() || DEFAULT_PUBLIC_RELAY_ORIGIN).replace(/\/+$/, "");

    let hookId: string | undefined;
    let signingSecret: string;
    let endpointPath: string;
    if (this.deps.eventHooks) {
      const created = this.deps.eventHooks.createWebhook({ name: label, description: "一键生成的托管入站 Webhook", channel: "main" });
      hookId = created.webhook.hookId;
      signingSecret = created.secret;
      endpointPath = created.webhook.endpointPath;
    } else {
      signingSecret = `whsec_${randomBytes(MANAGED_WEBHOOK_SECRET_BYTES).toString("hex")}`;
      hookId = `whk_${randomBytes(MANAGED_WEBHOOK_ID_BYTES).toString("hex")}`;
      endpointPath = `/v1/assistant/webhooks/${hookId}`;
    }

    const maskedHint = maskSecretPreview(signingSecret) ?? "••••";
    const connectorId = `conn_webhook_${randomBytes(MANAGED_WEBHOOK_ID_BYTES).toString("hex")}`;
    const webhookUrl = `${origin}${endpointPath}`;

    const eff = this.deps.config.effective();
    const existing = eff.connectors ?? [];
    const nextConnector: AssistantConnectorConfig = {
      id: connectorId, kind: "webhook", role: "subscription", label, enabled: true, endpoint: webhookUrl,
      accountHint: `已托管签名密钥 (${maskedHint})`, note: "中继托管 Webhook · HMAC-SHA256 验签与加密保险库保存",
      lastTestedAt: now, lastTestOk: true, lastTestMessage: "托管 Webhook 已一键生成并启用",
    };

    const prevGeneric = this.deps.config.openGenericConnectorSecret(connectorId);
    let wroteSecret = false;
    this.deps.connectorSetupFlow.beginExternalConnect(connectorId);
    try {
      this.deps.config.sealGenericConnectorSecret(connectorId, "webhook", { signingSecret, ...(hookId ? { hookId } : {}) }, opts.actor);
      wroteSecret = true;
      const said = this.deps.config.apply({ rev: eff.view.rev, connectors: [...existing, nextConnector] }, opts.actor);
      this.deps.onConfigMutated(opts.actor, `managed webhook: ${said}`);
    } catch (err) {
      if (hookId && this.deps.eventHooks) this.deps.eventHooks.deleteWebhook(hookId);
      if (wroteSecret) {
        this.deps.config.deleteConnectorSecret(connectorId);
        if (prevGeneric) this.deps.config.sealGenericConnectorSecret(connectorId, prevGeneric.kind, prevGeneric.secrets, opts.actor);
      }
      throw err;
    } finally {
      this.deps.connectorSetupFlow.endExternalConnect(connectorId);
    }

    this.deps.connectorSetupFlow.notifyExternalConnectorReady("webhook", connectorId, label, {
      configuredVia: opts.source === "settings" ? "settings" : "inline_card",
      ...(opts.setupId ? { targetSetupId: opts.setupId } : {}),
      accountHint: nextConnector.accountHint, sourceAttemptId: attemptId, webhookUrl,
    });

    return {
      id: attemptId, connectorKind: "webhook", mode: "managed_webhook", status: "connected",
      actionLabel: "一键生成专属接收地址", instruction: "已为你生成专属托管 Webhook 接收地址与一次性签名密钥，外部系统可直接发 HMAC-SHA256 签名 POST。",
      statusText: "托管 Webhook 已就绪并自动恢复任务", createdAt: now, expiresAt: now + GITHUB_DEVICE_FLOW_MAX_POLL_MS,
      connectorId, connectorLabel: label, accountHint: nextConnector.accountHint,
      ...(hookId ? { hookId } : {}), webhookUrl, maskedSecretHint: maskedHint, signingSecret,
    };
  }

  async discoverConnector(
    raw: { connectorKind?: unknown; url?: unknown; presetId?: unknown; setupId?: unknown; label?: unknown; autoConnect?: unknown; source?: unknown },
    actor: string,
  ): Promise<ConnectorDiscoverResult> {
    return runConnectorDiscovery(raw, actor, {
      lookup: this.lookup,
      fetchImpl: this.deps.fetchImpl,
      persistConnector: (p) => this.persistConnectorAtomically(p),
    });
  }

  poll(id: string): ConnectorQuickAuthAttemptView | null {
    const a = this.attempts.get(id);
    if (!a) return null;
    if (this.isOpen(a) && a.status !== "saving" && this.now() > a.expiresAt) {
      a.status = "expired"; a.errorCode = "expired_token";
      a.statusText = "授权码已过期，请点击刷新授权码重试"; a.controller.abort();
    }
    return this.toPublicView(a);
  }

  cancel(id: string): ConnectorQuickAuthAttemptView | null {
    const a = this.attempts.get(id);
    if (!a) return null;
    if (a.status === "saving" || a.status === "connected") return this.toPublicView(a);
    if (this.isOpen(a)) { a.status = "cancelled"; a.statusText = "已取消本次快捷授权"; }
    a.controller.abort();
    return this.toPublicView(a);
  }

  close(): void {
    for (const a of this.attempts.values()) a.controller.abort();
    this.attempts.clear();
  }
}
