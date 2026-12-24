import { createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  SOCIAL_QR_PLATFORMS,
  type AssistantConnectorConfig,
  type AssistantConnectorKind,
  type SocialProvisionAttemptView,
  type SocialProvisionErrorCode,
  type SocialProvisionStage,
  type SocialProvisionStatus,
  type SocialQrPlatform,
} from "@herdr-pocket/protocol";
import type { ConnectorSecretRecord } from "./configstore.ts";
import { FEISHU_REQUIRED_EVENTS, FEISHU_REQUIRED_TENANT_SCOPES } from "./feishuBridge.ts";

export {
  SOCIAL_QR_PLATFORMS,
  type SocialProvisionAttemptView,
  type SocialProvisionErrorCode,
  type SocialProvisionStage,
  type SocialProvisionStatus,
  type SocialQrPlatform,
};

export interface SocialProvisionDiagnostic {
  attemptId: string;
  platform: SocialQrPlatform;
  stage: SocialProvisionStage;
  errorCode: SocialProvisionErrorCode;
  referenceId: string;
  httpStatus?: number;
  providerCode?: string;
}

export interface ProvisionedConnectorPayload {
  kind: AssistantConnectorKind;
  label: string;
  botName?: string;
  endpoint?: string;
  accountHint?: string;
  note: string;
  region?: "feishu" | "lark";
  /** Server-side credentials sealed immediately into ConfigStore; NEVER surfaced in status views. */
  credentials?: ConnectorSecretRecord;
}

export interface SocialProvisionDeps {
  onConnected: (payload: ProvisionedConnectorPayload, actor: string, attemptId?: string) => Promise<AssistantConnectorConfig>;
  onDiagnostic?: (diag: SocialProvisionDiagnostic) => void;
  fetchImpl?: typeof fetch;
  ttlMs?: number;
  pollIntervalOverrideMs?: number;
  now?: () => number;
}

interface InternalAttempt extends SocialProvisionAttemptView {
  actor: string;
  controller: AbortController;
  qrReady: Promise<void>;
  resolveQrReady: () => void;
}

class ProvisionFailure extends Error {
  readonly code: SocialProvisionErrorCode;
  readonly stage: SocialProvisionStage;
  readonly hint: string;
  readonly httpStatus?: number;
  readonly providerCode?: string;

  constructor(
    code: SocialProvisionErrorCode,
    stage: SocialProvisionStage,
    message: string,
    hint: string,
    extra: { httpStatus?: number; providerCode?: string } = {},
  ) {
    super(message);
    this.name = "ProvisionFailure";
    this.code = code;
    this.stage = stage;
    this.hint = hint;
    if (extra.httpStatus !== undefined) this.httpStatus = extra.httpStatus;
    if (extra.providerCode !== undefined) this.providerCode = extra.providerCode;
  }
}

// ---------------------------------------------------------------------------
// Documented Protocol Constants
// ---------------------------------------------------------------------------

/** Default QR session lifetime (5 minutes) aligned with platform QR expiry windows. */
const DEFAULT_TTL_MS = 5 * 60_000;
/** Minimum QR session lifetime clamp in seconds for platforms returning small/invalid expires_in. */
const MIN_QR_TTL_S = 60;
/** Maximum simultaneous tracked provisioning attempts per relay instance. */
const MAX_ATTEMPTS = 6;
/** Finished attempts retained briefly so in-flight UI poll requests observe terminal state. */
const ATTEMPT_RETENTION_AFTER_DONE_MS = 60_000;
/** Default bounded wait in beginReady() for upstream QR URL issuance. */
const BEGIN_READY_WAIT_MS = 6_000;
/** Standard HTTP timeout for short JSON registration/poll requests. */
const HTTP_TIMEOUT_MS = 15_000;
/** Best-effort Feishu /bot/v3/info profile lookup timeout after QR approval. */
const FEISHU_BOT_INFO_TIMEOUT_MS = 5_000;
/** WeChat iLink get_qrcode_status long-poll hold duration. */
const WECHAT_LONG_POLL_TIMEOUT_MS = 35_000;
/** WeChat status poll sleep between requests (ms). */
const WECHAT_POLL_INTERVAL_MS = 1_500;
/** QQ bind task poll cadence (ms). */
const QQ_POLL_INTERVAL_MS = 2_000;
/** WeCom QR status poll cadence (ms). */
const WECOM_POLL_INTERVAL_MS = 3_000;
/** Feishu / DingTalk default poll cadence (seconds) when server omits interval. */
const DEFAULT_DEVICE_FLOW_POLL_S = 5;
/** Production poll interval floor and ceiling (ms). */
const MIN_POLL_INTERVAL_MS = 1_000;
const MAX_POLL_INTERVAL_MS = 10_000;
/** Backoff step when Feishu RFC 8628 returns slow_down without an interval. */
const FEISHU_SLOW_DOWN_INCREMENT_MS = 2_000;
/** WeChat iLink protocol application headers. */
const WECHAT_ILINK_APP_ID = "bot";
const WECHAT_ILINK_CLIENT_VERSION = String((2 << 16) | (4 << 8) | 6);
/** QQ AES-256-GCM bind secret parameters: key(32B), raw = iv(12B) + ciphertext + tag(16B). */
const QQ_AES_KEY_BYTES = 32;
const QQ_GCM_IV_BYTES = 12;
const QQ_GCM_TAG_BYTES = 16;
/** Safe upper bounds for public UI metadata fields. */
const SAFE_ERROR_TEXT_MAX_CHARS = 160;
const ACCOUNT_HINT_MAX_CHARS = 48;
/** Canonical source parameter identifying Herdr Pocket to official IM onboarding flows. */
const PROVISION_SOURCE_ID = "herdr-pocket";

const FEISHU_REGISTRATION_PATH = "/oauth/v1/app/registration";
const FEISHU_OPEN_API_BASE = "https://open.feishu.cn";
const LARK_OPEN_API_BASE = "https://open.larksuite.com";
const QQ_CREATE_BIND_TASK_URL = "https://q.qq.com/lite/create_bind_task";
const QQ_POLL_BIND_RESULT_URL = "https://q.qq.com/lite/poll_bind_result";
const QQ_CONNECT_PAGE_BASE = "https://q.qq.com/qqbot/openclaw/connect.html";
const WECHAT_ILINK_DEFAULT_BASE = "https://ilinkai.weixin.qq.com/";

/** Pre-authorized Feishu tenant scopes and event subscriptions embedded in QR addons. */
export const FEISHU_QR_ADDONS = {
  scopes: {
    tenant: [
      ...new Set([
        ...FEISHU_REQUIRED_TENANT_SCOPES,
        "im:message",
        "im:message.group_msg",
        "im:chat:readonly",
      ]),
    ],
  },
  events: {
    items: {
      tenant: [...FEISHU_REQUIRED_EVENTS],
    },
  },
  callbacks: { items: [] as string[] },
} as const;

const INSTRUCTIONS: Record<SocialQrPlatform, string> = {
  wechat: "用手机微信扫一扫，确认授权后自动接入私人助理。",
  feishu: "用手机飞书 / Lark 扫一扫，按提示确认创建机器人应用，完成后自动接入。",
  qq: "用手机 QQ 扫一扫，按提示确认创建并绑定 QQ 机器人，完成后自动接入。",
  wecom: "用企业微信扫一扫，确认创建智能机器人，完成后自动接入。",
  dingtalk: "用手机钉钉扫一扫，确认授权机器人应用，完成后自动接入。",
};

export function isSocialQrPlatform(value: unknown): value is SocialQrPlatform {
  return typeof value === "string" && (SOCIAL_QR_PLATFORMS as readonly string[]).includes(value);
}

/** Encodes Feishu QR pre-authorization addons payload as gzip + base64url (no padding). */
export function encodeFeishuAddons(addons: unknown = FEISHU_QR_ADDONS): string {
  const json = Buffer.from(JSON.stringify(addons), "utf8");
  return gzipSync(json).toString("base64url");
}

/**
 * Decrypts QQ official QR bind secret (`bot_encrypt_secret`) using AES-256-GCM.
 * Wire layout: base64(`iv(12) + ciphertext + authTag(16)`).
 */
export function decryptQqBindSecret(encryptedSecretB64: string, aesKeyB64: string): string {
  const key = Buffer.from(aesKeyB64.trim(), "base64");
  const raw = Buffer.from(encryptedSecretB64.trim(), "base64");
  if (key.byteLength !== QQ_AES_KEY_BYTES || raw.byteLength < QQ_GCM_IV_BYTES + QQ_GCM_TAG_BYTES) {
    throw new Error("invalid qq encrypted secret payload");
  }
  const iv = raw.subarray(0, QQ_GCM_IV_BYTES);
  const tag = raw.subarray(raw.byteLength - QQ_GCM_TAG_BYTES);
  const ciphertext = raw.subarray(QQ_GCM_IV_BYTES, raw.byteLength - QQ_GCM_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8").trim();
  if (!plain) throw new Error("empty qq secret after decryption");
  return plain;
}

/** Strict HTTPS host allowlist so upstream redirects or tampered URLs can never become QR targets. */
export function pinHttpsHost(
  value: string | undefined,
  allowedHosts: readonly string[],
  opts: { allowSubdomains?: boolean } = {},
): string | undefined {
  if (!value || typeof value !== "string") return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    if (url.port !== "" && url.port !== "443") return undefined;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const ok = allowedHosts.some((allowed) =>
      opts.allowSubdomains ? host === allowed || host.endsWith(`.${allowed}`) : host === allowed,
    );
    return ok ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Strict HTTPS origin-only allowlist for API base URLs carrying Bearer credentials.
 * Rejects any non-root path, query string, or fragment so tokens can never leak to tampered paths.
 */
export function pinHttpsOriginOnly(
  value: string | undefined,
  allowedHosts: readonly string[],
  opts: { allowSubdomains?: boolean } = {},
): string | undefined {
  const pinned = pinHttpsHost(value, allowedHosts, opts);
  if (!pinned) return undefined;
  try {
    const url = new URL(pinned);
    if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
      return undefined;
    }
    return url.origin;
  } catch {
    return undefined;
  }
}

function safeProviderCode(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text && /^-?[A-Za-z0-9_.:-]{1,64}$/.test(text) ? text : undefined;
}

function isNonZeroCode(value: unknown): boolean {
  return value !== undefined && value !== null && value !== 0 && value !== "0";
}

function makeReferenceId(): string {
  return `SP-${randomBytes(4).toString("hex").toUpperCase()}`;
}

function wechatCommonHeaders(): Record<string, string> {
  return {
    "iLink-App-Id": WECHAT_ILINK_APP_ID,
    "iLink-App-ClientVersion": WECHAT_ILINK_CLIENT_VERSION,
  };
}

function wechatBeginHeaders(): Record<string, string> {
  const uin = Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString("base64");
  return {
    ...wechatCommonHeaders(),
    "content-type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": uin,
  };
}

function safeErrorText(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const clean = msg.replace(/[\r\n]+/g, " ").trim();
  if (!clean || /secret|token|password|authorization/i.test(clean)) return fallback;
  return clean.slice(0, SAFE_ERROR_TEXT_MAX_CHARS);
}

function isTimeoutError(err: unknown, outerSignal: AbortSignal): boolean {
  if (outerSignal.aborted) return false;
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || err.name === "AbortError";
}

async function fetchJsonWithStatus<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: {
    method: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    signal: AbortSignal;
    stage: SocialProvisionStage;
    allowErrorStatuses?: readonly number[];
  },
): Promise<{ status: number; ok: boolean; data: T | null }> {
  const timeoutMs = init.timeoutMs ?? HTTP_TIMEOUT_MS;
  const signal = AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: init.method,
      headers: { accept: "application/json", ...init.headers },
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: "error",
      signal,
    });
  } catch (err) {
    if (init.signal.aborted) throw err;
    if (isTimeoutError(err, init.signal)) {
      throw new ProvisionFailure(
        "timeout",
        init.stage,
        init.stage === "qr.begin" ? "向平台申请二维码超时" : "查询扫码状态超时",
        "请检查当前网络或服务端出网连接后刷新二维码重试。",
      );
    }
    throw new ProvisionFailure(
      "network_error",
      init.stage,
      init.stage === "qr.begin" ? "暂时无法连接平台申请二维码" : "查询扫码状态时网络连接异常",
      "请确认服务端可以访问对应平台接口后重试，或改用手动填写凭证。",
    );
  }

  let data: T | null = null;
  try {
    data = (await res.json()) as T;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const allowed = init.allowErrorStatuses?.includes(res.status) ?? false;
    if (allowed && data !== null && typeof data === "object") {
      return { status: res.status, ok: false, data };
    }
    const hint =
      res.status === 429
        ? "平台当前请求频率受限，请稍等几秒后再刷新二维码。"
        : res.status >= 500
          ? "平台扫码服务暂时异常，请稍后重试。"
          : "平台拒绝了本次扫码请求，请刷新二维码或改用手动填写凭证。";
    throw new ProvisionFailure(
      "http_error",
      init.stage,
      `上游扫码服务返回 HTTP ${res.status}`,
      hint,
      { httpStatus: res.status },
    );
  }

  if (data === null || typeof data !== "object") {
    throw new ProvisionFailure(
      "invalid_response",
      init.stage,
      "平台扫码服务返回了无法解析的数据",
      "请刷新二维码重试；若持续出现可改用手动填写凭证。",
      { httpStatus: res.status },
    );
  }
  return { status: res.status, ok: true, data };
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error("扫码已取消");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("扫码已取消"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchFeishuBotProfileBestEffort(
  fetchImpl: typeof fetch,
  region: "feishu" | "lark",
  appId: string,
  appSecret: string,
  outerSignal: AbortSignal,
): Promise<{ appName?: string; openId?: string } | null> {
  const apiBase = region === "lark" ? LARK_OPEN_API_BASE : FEISHU_OPEN_API_BASE;
  try {
    const tokenRes = await fetchImpl(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      redirect: "error",
      signal: AbortSignal.any([outerSignal, AbortSignal.timeout(FEISHU_BOT_INFO_TIMEOUT_MS)]),
    });
    if (!tokenRes.ok) return null;
    const tokenJson = (await tokenRes.json().catch(() => null)) as {
      code?: number;
      tenant_access_token?: string;
    } | null;
    if (!tokenJson || tokenJson.code !== 0 || typeof tokenJson.tenant_access_token !== "string" || !tokenJson.tenant_access_token) {
      return null;
    }
    const infoRes = await fetchImpl(`${apiBase}/open-apis/bot/v3/info`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${tokenJson.tenant_access_token}`,
        accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.any([outerSignal, AbortSignal.timeout(FEISHU_BOT_INFO_TIMEOUT_MS)]),
    });
    if (!infoRes.ok) return null;
    const infoJson = (await infoRes.json().catch(() => null)) as {
      code?: number;
      bot?: { app_name?: string; open_id?: string };
      data?: { bot?: { app_name?: string; open_id?: string } };
    } | null;
    if (!infoJson || (infoJson.code !== undefined && infoJson.code !== 0)) return null;
    const bot = infoJson.bot ?? infoJson.data?.bot;
    const appName = typeof bot?.app_name === "string" && bot.app_name.trim() ? bot.app_name.trim().slice(0, 64) : undefined;
    const openId = typeof bot?.open_id === "string" && bot.open_id.trim() ? bot.open_id.trim() : undefined;
    if (!appName && !openId) return null;
    return { ...(appName ? { appName } : {}), ...(openId ? { openId } : {}) };
  } catch {
    return null;
  }
}

/**
 * Pure-HTTPS QR quick-connect provisioner for all 5 Chinese & enterprise IM channels
 * (WeChat, Feishu/Lark, QQ, WeCom, DingTalk).
 * Never persists or exposes app secrets in status views; binds every QR URL to its
 * official platform domain before surfacing it to clients.
 */
export class SocialProvisioner {
  private readonly deps: SocialProvisionDeps;
  private readonly attempts = new Map<string, InternalAttempt>();
  private readonly ttlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(deps: SocialProvisionDeps) {
    this.deps = deps;
    this.ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  begin(platform: SocialQrPlatform, actor = "user"): SocialProvisionAttemptView {
    const attempt = this.createAttempt(platform, actor);
    return this.toView(attempt);
  }

  /** Starts QR provisioning and awaits the initial QR code (typically ~150-300ms) so the UI renders immediately. */
  async beginReady(platform: SocialQrPlatform, actor = "user", waitMs = BEGIN_READY_WAIT_MS): Promise<SocialProvisionAttemptView> {
    const attempt = this.createAttempt(platform, actor);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([attempt.qrReady, new Promise<void>((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return this.toView(attempt);
  }

  private createAttempt(platform: SocialQrPlatform, actor: string): InternalAttempt {
    this.evict();
    // Supersede any existing open non-saving attempt for the same platform so rapid retries cannot race.
    for (const prev of this.attempts.values()) {
      if (prev.platform === platform && this.isOpen(prev) && prev.status !== "saving") {
        prev.status = "cancelled";
        prev.statusText = "已被新的扫码会话替代";
        prev.controller.abort();
      }
    }
    const createdAt = this.now();
    const id = `sp_${randomUUID().slice(0, 12)}`;
    let resolveQrReady!: () => void;
    const qrReady = new Promise<void>((resolve) => { resolveQrReady = resolve; });
    const attempt: InternalAttempt = {
      id, platform, status: "starting", instruction: INSTRUCTIONS[platform],
      statusText: "正在向平台申请二维码…", createdAt, expiresAt: createdAt + this.ttlMs,
      actor, controller: new AbortController(), qrReady, resolveQrReady,
    };
    this.attempts.set(id, attempt);
    void this.run(attempt);
    return attempt;
  }

  poll(id: string): SocialProvisionAttemptView | null {
    const attempt = this.attempts.get(id);
    if (!attempt) return null;
    if (this.isOpen(attempt) && attempt.status !== "saving" && this.now() > attempt.expiresAt) {
      attempt.status = "expired"; attempt.errorCode = "expired"; attempt.stage = "qr.poll";
      attempt.statusText = "二维码已过期，请重新生成"; attempt.hint = "点击「刷新二维码」重新扫码即可。";
      attempt.controller.abort();
    }
    return this.toView(attempt);
  }

  cancel(id: string): SocialProvisionAttemptView | null {
    const attempt = this.attempts.get(id);
    if (!attempt) return null;
    if (attempt.status === "saving" || attempt.status === "connected") return this.toView(attempt);
    if (this.isOpen(attempt)) {
      attempt.status = "cancelled";
      attempt.statusText = "已取消扫码接入";
    }
    attempt.controller.abort();
    return this.toView(attempt);
  }

  close(): void {
    for (const attempt of this.attempts.values()) {
      attempt.controller.abort();
    }
    this.attempts.clear();
  }

  private isOpen(a: InternalAttempt): boolean {
    return (
      a.status === "starting" ||
      a.status === "pending" ||
      a.status === "scanned" ||
      a.status === "slow_down" ||
      a.status === "saving"
    );
  }

  private intervalMs(platformMs: number): number {
    if (this.deps.pollIntervalOverrideMs !== undefined) return Math.max(1, this.deps.pollIntervalOverrideMs);
    return Math.min(Math.max(platformMs, MIN_POLL_INTERVAL_MS), MAX_POLL_INTERVAL_MS);
  }

  private evict(): void {
    const now = this.now();
    for (const [id, attempt] of this.attempts) {
      const done =
        attempt.status === "connected" ||
        attempt.status === "cancelled" ||
        attempt.status === "failed" ||
        attempt.status === "expired";
      if ((done && now - attempt.createdAt > ATTEMPT_RETENTION_AFTER_DONE_MS) || now > attempt.expiresAt + ATTEMPT_RETENTION_AFTER_DONE_MS) {
        attempt.controller.abort();
        this.attempts.delete(id);
      }
    }
    while (this.attempts.size >= MAX_ATTEMPTS) {
      const oldest = [...this.attempts.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) break;
      oldest.controller.abort();
      this.attempts.delete(oldest.id);
    }
  }

  private toView(a: InternalAttempt): SocialProvisionAttemptView {
    return {
      id: a.id,
      platform: a.platform,
      status: a.status,
      ...(a.qrUrl && a.status !== "saving" && a.status !== "connected" ? { qrUrl: a.qrUrl } : {}),
      instruction: a.instruction,
      ...(a.statusText ? { statusText: a.statusText } : {}),
      expiresAt: a.expiresAt,
      createdAt: a.createdAt,
      ...(a.error ? { error: a.error } : {}),
      ...(a.errorCode ? { errorCode: a.errorCode } : {}),
      ...(a.stage ? { stage: a.stage } : {}),
      ...(a.hint ? { hint: a.hint } : {}),
      ...(a.httpStatus !== undefined ? { httpStatus: a.httpStatus } : {}),
      ...(a.providerCode ? { providerCode: a.providerCode } : {}),
      ...(a.referenceId ? { referenceId: a.referenceId } : {}),
      ...(a.connectorId ? { connectorId: a.connectorId } : {}),
      ...(a.connectorLabel ? { connectorLabel: a.connectorLabel } : {}),
    };
  }

  private async run(attempt: InternalAttempt): Promise<void> {
    try {
      let payload: ProvisionedConnectorPayload;
      if (attempt.platform === "wechat") payload = await this.runWechat(attempt);
      else if (attempt.platform === "feishu") payload = await this.runFeishu(attempt);
      else if (attempt.platform === "qq") payload = await this.runQq(attempt);
      else if (attempt.platform === "wecom") payload = await this.runWecom(attempt);
      else payload = await this.runDingtalk(attempt);

      if (attempt.status === "cancelled" || attempt.controller.signal.aborted) return;
      // Transition to saving and clear QR URL so QR expiry cannot interrupt persistence.
      attempt.status = "saving";
      attempt.qrUrl = undefined;
      attempt.statusText = "扫码已确认，正在保存账号配置…";
      let saved: AssistantConnectorConfig;
      try {
        saved = await this.deps.onConnected(payload, attempt.actor, attempt.id);
      } catch {
        throw new ProvisionFailure(
          "credentials_save_failed",
          "credentials.save",
          "扫码已确认，但保存连接失败",
          "请稍后刷新二维码重试，或检查服务端配置存储权限。",
        );
      }
      if ((attempt.status as SocialProvisionStatus) === "cancelled" || attempt.controller.signal.aborted) return;
      attempt.connectorId = saved.id;
      attempt.connectorLabel = saved.label;
      attempt.status = "connected";
      attempt.statusText = `已成功接入「${saved.label}」`;
    } catch (err) {
      if (attempt.status === "cancelled" || attempt.status === "expired" || attempt.controller.signal.aborted) return;
      const failure =
        err instanceof ProvisionFailure
          ? err
          : new ProvisionFailure(
              "provision_failed",
              attempt.qrUrl ? "qr.poll" : "qr.begin",
              safeErrorText(err, "扫码接入失败，请重试或改用手动凭证"),
              "请点击「刷新二维码」重试，或切换到「手动填凭证」。",
            );
      if (failure.code === "expired") {
        attempt.status = "expired";
        attempt.errorCode = "expired";
        attempt.stage = failure.stage;
        attempt.error = failure.message;
        attempt.statusText = failure.message;
        attempt.hint = failure.hint;
        return;
      }
      const referenceId = makeReferenceId();
      attempt.status = "failed";
      attempt.errorCode = failure.code;
      attempt.stage = failure.stage;
      attempt.error = failure.message;
      attempt.statusText = failure.message;
      attempt.hint = failure.hint;
      if (failure.httpStatus !== undefined) attempt.httpStatus = failure.httpStatus;
      if (failure.providerCode !== undefined) attempt.providerCode = failure.providerCode;
      attempt.referenceId = referenceId;
      try {
        this.deps.onDiagnostic?.({
          attemptId: attempt.id,
          platform: attempt.platform,
          stage: failure.stage,
          errorCode: failure.code,
          referenceId,
          ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
          ...(failure.providerCode !== undefined ? { providerCode: failure.providerCode } : {}),
        });
      } catch {
        // Never allow diagnostic reporting to overwrite the failure state.
      }
    } finally {
      attempt.resolveQrReady();
    }
  }

  private async runWechat(attempt: InternalAttempt): Promise<ProvisionedConnectorPayload> {
    const base = WECHAT_ILINK_DEFAULT_BASE;
    const { data: begun } = await fetchJsonWithStatus<{
      qrcode?: string;
      qrcode_img_content?: string;
      errcode?: number | string;
      ret?: number | string;
    }>(this.fetchImpl, `${base}ilink/bot/get_bot_qrcode?bot_type=3`, {
      method: "POST",
      headers: wechatBeginHeaders(),
      body: JSON.stringify({ local_token_list: [] }),
      stage: "qr.begin",
      signal: attempt.controller.signal,
    });
    if (!begun || isNonZeroCode(begun.errcode) || isNonZeroCode(begun.ret)) {
      const code = safeProviderCode(isNonZeroCode(begun?.errcode) ? begun?.errcode : begun?.ret);
      throw new ProvisionFailure(
        "provider_rejected",
        "qr.begin",
        "微信服务暂未开放当前二维码申请，请稍后重试",
        "微信服务拒绝了本次二维码申请，请稍后重试或改用手动填写凭证。",
        { ...(code ? { providerCode: code } : {}) },
      );
    }
    const qrcode = typeof begun.qrcode === "string" ? begun.qrcode.trim() : "";
    const qrUrl = pinHttpsHost(begun.qrcode_img_content, ["weixin.qq.com", "wechat.com"], { allowSubdomains: true });
    if (!qrcode || !qrUrl) {
      throw new ProvisionFailure(
        "invalid_qr",
        "qr.begin",
        "微信服务未返回有效二维码链接",
        "请点击「刷新二维码」重新申请。",
      );
    }
    attempt.qrUrl = qrUrl;
    attempt.status = "pending";
    attempt.statusText = "等待手机微信扫码…";
    attempt.expiresAt = this.now() + DEFAULT_TTL_MS;
    attempt.resolveQrReady();

    let pollBase = base;
    while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
      let statusRes: {
        status?: string;
        baseurl?: string;
        ilink_user_id?: string;
        ilink_bot_id?: string;
        bot_id?: string;
        bot_token?: string;
      } | null = null;
      try {
        const resp = await fetchJsonWithStatus<{
          status?: string;
          baseurl?: string;
          ilink_user_id?: string;
          ilink_bot_id?: string;
          bot_id?: string;
          bot_token?: string;
        }>(this.fetchImpl, `${pollBase}ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`, {
          method: "GET",
          headers: wechatCommonHeaders(),
          timeoutMs: WECHAT_LONG_POLL_TIMEOUT_MS,
          stage: "qr.poll",
          signal: attempt.controller.signal,
        });
        statusRes = resp.data;
      } catch (err) {
        // Normal long-poll timeout while waiting for user scan: continue polling until expiresAt.
        if (err instanceof ProvisionFailure && err.code === "timeout" && !attempt.controller.signal.aborted) {
          continue;
        }
        throw err;
      }
      const st = statusRes?.status;
      if (st === "confirmed") {
        const rawBase = typeof statusRes?.baseurl === "string" ? statusRes.baseurl.trim() : "";
        const verifiedOrigin = rawBase
          ? pinHttpsOriginOnly(rawBase, ["weixin.qq.com", "wechat.com"], { allowSubdomains: true })
          : base.replace(/\/+$/, "");
        if (!verifiedOrigin) {
          throw new ProvisionFailure(
            "invalid_qr",
            "qr.poll",
            "微信返回的服务地址不在官方域名白名单",
            "请点击「刷新二维码」重新扫码。",
          );
        }
        const botToken = typeof statusRes?.bot_token === "string" ? statusRes.bot_token.trim() : "";
        if (!botToken) {
          throw new ProvisionFailure(
            "credentials_invalid",
            "qr.poll",
            "微信扫码结果缺少机器人凭证",
            "请点击「刷新二维码」重新确认授权。",
          );
        }
        const normalizedBase = verifiedOrigin.replace(/\/+$/, "");
        const verifiedBase = `${normalizedBase}/`;
        const botId = (statusRes?.ilink_bot_id || statusRes?.bot_id || "").trim() || undefined;
        const ownerIlinkId = (statusRes?.ilink_user_id || "").trim() || undefined;
        const hint = (ownerIlinkId || botId || "微信扫码账号").slice(0, ACCOUNT_HINT_MAX_CHARS);
        return {
          kind: "wechat",
          label: "微信",
          endpoint: verifiedBase,
          accountHint: hint,
          note: "微信扫码快速接入 · iLink 长轮询双向收发",
          credentials: {
            kind: "wechat",
            botToken,
            baseUrl: normalizedBase,
            ...(botId ? { botId } : {}),
            ...(ownerIlinkId ? { ownerIlinkId } : {}),
          },
        };
      }
      if (st === "scaned" || st === "scaned_but_redirect" || st === "binded_redirect") {
        attempt.status = "scanned";
        attempt.statusText = "已扫码，请在手机微信上点击确认";
        const redirected = pinHttpsOriginOnly(statusRes?.baseurl, ["weixin.qq.com", "wechat.com"], {
          allowSubdomains: true,
        });
        if (redirected) pollBase = `${redirected}/`;
      } else if (st === "need_verifycode") {
        throw new ProvisionFailure(
          "verify_required",
          "qr.poll",
          "微信要求在手机端完成额外安全验证",
          "请先在手机微信完成安全验证后，重新点击「刷新二维码」再次扫码。",
        );
      } else if (st === "verify_code_blocked") {
        throw new ProvisionFailure(
          "verify_blocked",
          "qr.poll",
          "微信安全验证暂被限制，请稍后再试",
          "当前账号验证次数受限，请稍等片刻后重新扫码。",
        );
      } else if (st === "expired") {
        throw new ProvisionFailure(
          "expired",
          "qr.poll",
          "二维码已过期，请重新生成",
          "点击「刷新二维码」即可重新扫码。",
        );
      }
      await sleepAbortable(this.intervalMs(WECHAT_POLL_INTERVAL_MS), attempt.controller.signal);
    }
    throw new ProvisionFailure("expired", "qr.poll", "二维码已过期，请重新生成", "点击「刷新二维码」即可重新扫码。");
  }

  private async runFeishu(attempt: InternalAttempt): Promise<ProvisionedConnectorPayload> {
    let baseUrl = "https://accounts.feishu.cn";
    const form = new URLSearchParams({
      action: "begin",
      archetype: "PersonalAgent",
      auth_method: "client_secret",
      request_user_info: "open_id",
    });
    const { data: begun } = await fetchJsonWithStatus<{
      device_code?: string;
      verification_uri_complete?: string;
      expires_in?: number;
      expire_in?: number;
      interval?: number;
      error?: string;
      error_description?: string;
    }>(this.fetchImpl, `${baseUrl}${FEISHU_REGISTRATION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      stage: "qr.begin",
      allowErrorStatuses: [400],
      signal: attempt.controller.signal,
    });
    if (!begun || begun.error) {
      throw new ProvisionFailure(
        "provider_rejected",
        "qr.begin",
        "飞书注册服务拒绝了二维码申请",
        "请稍后刷新二维码重试，或切换到「手动填凭证」。",
        { ...(safeProviderCode(begun?.error) ? { providerCode: safeProviderCode(begun?.error) } : {}) },
      );
    }
    const deviceCode = typeof begun.device_code === "string" ? begun.device_code.trim() : "";
    const verifiedUri = pinHttpsHost(begun.verification_uri_complete, ["feishu.cn", "larksuite.com"], {
      allowSubdomains: true,
    });
    if (!deviceCode || !verifiedUri) {
      throw new ProvisionFailure(
        "invalid_qr",
        "qr.begin",
        "飞书注册服务未返回完整二维码信息",
        "请点击「刷新二维码」重试。",
      );
    }
    const qrTarget = new URL(verifiedUri);
    qrTarget.searchParams.set("from", "sdk");
    qrTarget.searchParams.set("source", PROVISION_SOURCE_ID);
    qrTarget.searchParams.set("tp", "sdk");
    qrTarget.searchParams.set("createOnly", "true");
    qrTarget.searchParams.set("name", "Herdr Pocket 助理");
    qrTarget.searchParams.set("desc", "在飞书里直接对话的私人 AI 助理");
    qrTarget.searchParams.set("addons", encodeFeishuAddons(FEISHU_QR_ADDONS));
    const safeQrHref = pinHttpsHost(qrTarget.href, ["feishu.cn", "larksuite.com"], { allowSubdomains: true });
    if (!safeQrHref) {
      throw new ProvisionFailure(
        "invalid_qr",
        "qr.begin",
        "飞书二维码链接未通过安全域名校验",
        "请点击「刷新二维码」重试。",
      );
    }
    attempt.qrUrl = safeQrHref;
    attempt.status = "pending";
    attempt.statusText = "等待手机飞书扫码确认…";
    attempt.expiresAt = this.now() + Math.max(MIN_QR_TTL_S, begun.expires_in ?? begun.expire_in ?? DEFAULT_TTL_MS / 1000) * 1000;
    attempt.resolveQrReady();
    let pollMs = this.intervalMs((begun.interval ?? DEFAULT_DEVICE_FLOW_POLL_S) * 1000);

    while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
      await sleepAbortable(pollMs, attempt.controller.signal);
      // RFC 8628 device flow returns HTTP 400 with {"error":"authorization_pending"|"slow_down"|...}
      // while waiting for the user to scan. Parse JSON before treating 400 as a hard failure.
      const { data: polled, status: httpStatus } = await fetchJsonWithStatus<{
        client_id?: string;
        client_secret?: string;
        error?: string;
        error_description?: string;
        interval?: number;
        user_info?: { tenant_brand?: string; open_id?: string };
      }>(this.fetchImpl, `${baseUrl}${FEISHU_REGISTRATION_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ action: "poll", device_code: deviceCode }).toString(),
        stage: "qr.poll",
        allowErrorStatuses: [400, 429],
        signal: attempt.controller.signal,
      });
      if (!polled) continue;
      if (polled.user_info?.tenant_brand === "lark" && baseUrl !== "https://accounts.larksuite.com") {
        baseUrl = "https://accounts.larksuite.com";
        attempt.statusText = "检测到 Lark 租户，正在切换域名继续确认…";
        continue;
      }
      if (polled.client_id && polled.client_secret) {
        attempt.status = "saving"; attempt.qrUrl = undefined; attempt.statusText = "扫码已确认，正在保存账号配置…";
        const isLark = polled.user_info?.tenant_brand === "lark" || baseUrl.includes("larksuite.com");
        const region = isLark ? "lark" : "feishu";
        const appId = polled.client_id.trim();
        const appSecret = polled.client_secret.trim();
        const ownerOpenId =
          typeof polled.user_info?.open_id === "string" && polled.user_info.open_id.trim()
            ? polled.user_info.open_id.trim()
            : undefined;
        const profile = await fetchFeishuBotProfileBestEffort(
          this.fetchImpl,
          region,
          appId,
          appSecret,
          attempt.controller.signal,
        );
        return {
          kind: "feishu",
          label: profile?.appName || (isLark ? "Lark" : "飞书"),
          ...(profile?.appName ? { botName: profile.appName } : {}),
          endpoint: `feishu://${region}/${appId}`,
          accountHint: appId.slice(0, ACCOUNT_HINT_MAX_CHARS),
          region,
          note: "飞书扫码创建机器人 · 长连接双向收发",
          credentials: {
            kind: "feishu",
            region,
            appId,
            appSecret,
            ...(profile?.openId ? { botOpenId: profile.openId } : {}),
            ...(profile?.appName ? { botName: profile.appName } : {}),
            ...(ownerOpenId ? { ownerOpenId } : {}),
          },
        };
      }
      if (polled.error === "authorization_pending") {
        if (attempt.status === "slow_down") attempt.status = "pending";
        attempt.statusText = "等待手机飞书扫码确认…";
        continue;
      }
      if (polled.error === "slow_down" || httpStatus === 429) {
        attempt.status = "slow_down";
        attempt.statusText = "飞书提示放慢轮询频率，继续等待扫码…";
        const serverInterval = Number(polled.interval);
        pollMs = Number.isFinite(serverInterval) && serverInterval > 0
          ? this.intervalMs(serverInterval * 1000)
          : Math.min(pollMs + FEISHU_SLOW_DOWN_INCREMENT_MS, MAX_POLL_INTERVAL_MS);
        continue;
      }
      if (polled.error === "access_denied") {
        throw new ProvisionFailure(
          "access_denied",
          "qr.poll",
          "已在手机端拒绝本次接入",
          "如需接入，请点击「刷新二维码」并在手机飞书点击确认授权。",
          { providerCode: "access_denied" },
        );
      }
      if (polled.error === "expired_token") {
        throw new ProvisionFailure(
          "expired",
          "qr.poll",
          "二维码已过期，请重新生成",
          "点击「刷新二维码」即可重新扫码。",
          { providerCode: "expired_token" },
        );
      }
      if (polled.error) {
        throw new ProvisionFailure(
          "provider_rejected",
          "qr.poll",
          "飞书扫码注册未通过，请重新扫码",
          "请点击「刷新二维码」重试，或改用「手动填凭证」输入 App ID 与密钥。",
          {
            httpStatus,
            ...(safeProviderCode(polled.error) ? { providerCode: safeProviderCode(polled.error) } : {}),
          },
        );
      }
    }
    throw new ProvisionFailure("expired", "qr.poll", "二维码已过期，请重新生成", "点击「刷新二维码」即可重新扫码。");
  }

  private async runQq(attempt: InternalAttempt): Promise<ProvisionedConnectorPayload> {
    const aesKeyB64 = randomBytes(QQ_AES_KEY_BYTES).toString("base64");
    const { data: begun } = await fetchJsonWithStatus<{
      retcode?: number | string;
      msg?: string;
      data?: { task_id?: string; connect_url?: string };
    }>(this.fetchImpl, QQ_CREATE_BIND_TASK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: aesKeyB64 }),
      stage: "qr.begin",
      signal: attempt.controller.signal,
    });
    const taskId = typeof begun?.data?.task_id === "string" ? begun.data.task_id.trim() : "";
    if (!begun || isNonZeroCode(begun.retcode) || !taskId) {
      const code = safeProviderCode(begun?.retcode);
      throw new ProvisionFailure(
        "provider_rejected",
        "qr.begin",
        safeErrorText(begun?.msg, "QQ 机器人扫码初始化失败"),
        "请稍后点击「刷新二维码」重试，或改用「手动填凭证」填写 AppID 与 AppSecret。",
        { ...(code ? { providerCode: code } : {}) },
      );
    }
    const candidateUrl = begun.data?.connect_url
      ? begun.data.connect_url
      : `${QQ_CONNECT_PAGE_BASE}?task_id=${encodeURIComponent(taskId)}&source=${PROVISION_SOURCE_ID}&_wv=2`;
    const qrUrl = pinHttpsHost(candidateUrl, ["q.qq.com"]);
    if (!qrUrl) {
      throw new ProvisionFailure(
        "invalid_qr",
        "qr.begin",
        "QQ 返回的扫码链接不在官方域名白名单",
        "请点击「刷新二维码」重试。",
      );
    }
    attempt.qrUrl = qrUrl;
    attempt.status = "pending";
    attempt.statusText = "等待手机 QQ 扫码确认…";
    attempt.expiresAt = this.now() + DEFAULT_TTL_MS;
    attempt.resolveQrReady();

    while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
      await sleepAbortable(this.intervalMs(QQ_POLL_INTERVAL_MS), attempt.controller.signal);
      const { data: polled } = await fetchJsonWithStatus<{
        retcode?: number | string;
        msg?: string;
        data?: {
          status?: number | string;
          bot_appid?: string;
          bot_encrypt_secret?: string;
          user_openid?: string;
        };
      }>(this.fetchImpl, QQ_POLL_BIND_RESULT_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task_id: taskId }),
        stage: "qr.poll",
        signal: attempt.controller.signal,
      });
      if (!polled || isNonZeroCode(polled.retcode)) {
        const code = safeProviderCode(polled?.retcode);
        throw new ProvisionFailure(
          "provider_rejected",
          "qr.poll",
          safeErrorText(polled?.msg, "QQ 扫码状态查询失败"),
          "请点击「刷新二维码」重试，或改用手动填写凭证。",
          { ...(code ? { providerCode: code } : {}) },
        );
      }
      const st = Number(polled.data?.status ?? 0);
      if (st === 2) {
        const appId = typeof polled.data?.bot_appid === "string" ? polled.data.bot_appid.trim() : "";
        const encSecret = typeof polled.data?.bot_encrypt_secret === "string" ? polled.data.bot_encrypt_secret.trim() : "";
        const ownerOpenId =
          typeof polled.data?.user_openid === "string" && polled.data.user_openid.trim()
            ? polled.data.user_openid.trim()
            : undefined;
        if (!appId || !encSecret) {
          throw new ProvisionFailure(
            "credentials_invalid",
            "qr.poll",
            "QQ 扫码结果缺少机器人凭证",
            "请点击「刷新二维码」重新确认绑定。",
          );
        }
        let appSecret: string;
        try {
          appSecret = decryptQqBindSecret(encSecret, aesKeyB64);
        } catch {
          throw new ProvisionFailure(
            "credentials_invalid",
            "qr.poll",
            "QQ 机器人加密凭证解密校验失败",
            "请点击「刷新二维码」重新扫码，或改用手动填写凭证。",
          );
        }
        return {
          kind: "qq",
          label: "QQ",
          endpoint: `qq://bot/${appId}`,
          accountHint: appId.slice(0, ACCOUNT_HINT_MAX_CHARS),
          note: "QQ 扫码创建机器人 · 长连接双向收发",
          credentials: {
            kind: "qq",
            appId,
            appSecret,
            ...(ownerOpenId ? { ownerOpenId } : {}),
          },
        };
      }
      if (st === 1) {
        attempt.status = "scanned";
        attempt.statusText = "已扫码，请在手机 QQ 上点击确认";
      } else if (st === 3) {
        throw new ProvisionFailure("expired", "qr.poll", "二维码已过期，请重新生成", "点击「刷新二维码」即可重新扫码。");
      } else if (st !== 0) {
        throw new ProvisionFailure(
          "provider_rejected",
          "qr.poll",
          `QQ 绑定返回异常状态（${st}）`,
          "请点击「刷新二维码」重试，或改用手动填写凭证。",
          { providerCode: safeProviderCode(st) },
        );
      }
    }
    throw new ProvisionFailure("expired", "qr.poll", "二维码已过期，请重新生成", "点击「刷新二维码」即可重新扫码。");
  }

  private async runWecom(attempt: InternalAttempt): Promise<ProvisionedConnectorPayload> {
    const plat = process.platform === "win32" ? "2" : process.platform === "linux" ? "3" : "1";
    const genUrl = `https://work.weixin.qq.com/ai/qc/generate?source=${PROVISION_SOURCE_ID}&plat=${plat}`;
    const { data: begun } = await fetchJsonWithStatus<{ data?: { scode?: string; auth_url?: string } }>(
      this.fetchImpl,
      genUrl,
      {
        method: "GET",
        stage: "qr.begin",
        signal: attempt.controller.signal,
      },
    );
    const scode = begun?.data?.scode?.trim() ?? "";
    const authUrl = pinHttpsHost(begun?.data?.auth_url, ["work.weixin.qq.com"]);
    if (!scode || !authUrl) {
      throw new ProvisionFailure(
        "invalid_qr",
        "qr.begin",
        "企业微信二维码服务返回了无效数据",
        "请点击「刷新二维码」重试，或改用手动填写凭证。",
      );
    }
    attempt.qrUrl = authUrl;
    attempt.status = "pending";
    attempt.statusText = "等待企业微信扫码确认…";
    attempt.expiresAt = this.now() + DEFAULT_TTL_MS;
    attempt.resolveQrReady();

    const pollUrl = `https://work.weixin.qq.com/ai/qc/query_result?scode=${encodeURIComponent(scode)}`;
    while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
      await sleepAbortable(this.intervalMs(WECOM_POLL_INTERVAL_MS), attempt.controller.signal);
      const { data: polled } = await fetchJsonWithStatus<{
        data?: { status?: string; bot_info?: { botid?: string; secret?: string } };
      }>(this.fetchImpl, pollUrl, {
        method: "GET",
        stage: "qr.poll",
        signal: attempt.controller.signal,
      });
      const st = polled?.data?.status?.toLowerCase();
      if (st === "success") {
        const botId = polled?.data?.bot_info?.botid?.trim() ?? "";
        const secret = polled?.data?.bot_info?.secret?.trim() ?? "";
        if (!botId || !secret) {
          throw new ProvisionFailure(
            "credentials_invalid",
            "qr.poll",
            "企业微信扫码结果缺少机器人标识",
            "请刷新二维码重新授权，或改用手动填写凭证。",
          );
        }
        return {
          kind: "wecom",
          label: "企业微信",
          endpoint: `wecom://bot/${botId}`,
          accountHint: botId.slice(0, ACCOUNT_HINT_MAX_CHARS),
          note: "企业微信扫码快速接入 · 智能机器人长连接",
          credentials: {
            kind: "wecom",
            botId,
            secret,
          },
        };
      }
      if (st === "scanned" || st === "scaned") {
        attempt.status = "scanned";
        attempt.statusText = "已扫码，请在企业微信上点击确认";
      } else if (st === "expired" || st === "timeout") {
        throw new ProvisionFailure("expired", "qr.poll", "二维码已过期，请重新生成", "点击「刷新二维码」即可重新扫码。");
      } else if (st === "fail" || st === "failed" || st === "error") {
        throw new ProvisionFailure(
          "provider_rejected",
          "qr.poll",
          "企业微信拒绝了此次创建",
          "请确认当前企业微信账号具备创建机器人权限后重试。",
          { providerCode: st },
        );
      }
    }
    throw new ProvisionFailure("expired", "qr.poll", "二维码已过期，请重新生成", "点击「刷新二维码」即可重新扫码。");
  }

  private async runDingtalk(attempt: InternalAttempt): Promise<ProvisionedConnectorPayload> {
    const base = "https://oapi.dingtalk.com";
    const { data: init } = await fetchJsonWithStatus<{ errcode?: number | string; nonce?: string }>(
      this.fetchImpl,
      `${base}/app/registration/init`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "DING_DWS_CLAW" }),
        stage: "qr.begin",
        signal: attempt.controller.signal,
      },
    );
    if (!init || isNonZeroCode(init.errcode) || !init.nonce) {
      throw new ProvisionFailure(
        "provider_rejected",
        "qr.begin",
        "钉钉扫码初始化失败",
        "请稍后点击「刷新二维码」重试，或改用手动填写凭证。",
        { ...(safeProviderCode(init?.errcode) ? { providerCode: safeProviderCode(init?.errcode) } : {}) },
      );
    }
    const { data: begun } = await fetchJsonWithStatus<{
      errcode?: number | string;
      device_code?: string;
      verification_uri_complete?: string;
      expires_in?: number;
      interval?: number;
    }>(this.fetchImpl, `${base}/app/registration/begin`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: init.nonce }),
      stage: "qr.begin",
      signal: attempt.controller.signal,
    });
    if (!begun || isNonZeroCode(begun.errcode)) {
      throw new ProvisionFailure(
        "provider_rejected",
        "qr.begin",
        "钉钉拒绝了本次二维码生成",
        "请稍后点击「刷新二维码」重试，或改用手动填写凭证。",
        { ...(safeProviderCode(begun?.errcode) ? { providerCode: safeProviderCode(begun?.errcode) } : {}) },
      );
    }
    const deviceCode = begun.device_code?.trim() ?? "";
    const qrUrl = pinHttpsHost(begun.verification_uri_complete, ["dingtalk.com"], { allowSubdomains: true });
    if (!deviceCode || !qrUrl) {
      throw new ProvisionFailure(
        "invalid_qr",
        "qr.begin",
        "钉钉注册未返回有效二维码",
        "请点击「刷新二维码」重试。",
      );
    }
    attempt.qrUrl = qrUrl;
    attempt.status = "pending";
    attempt.statusText = "等待手机钉钉扫码确认…";
    attempt.expiresAt = this.now() + Math.max(MIN_QR_TTL_S, begun.expires_in ?? DEFAULT_TTL_MS / 1000) * 1000;
    attempt.resolveQrReady();
    const pollMs = this.intervalMs((begun.interval ?? DEFAULT_DEVICE_FLOW_POLL_S) * 1000);

    while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
      await sleepAbortable(pollMs, attempt.controller.signal);
      const { data: polled } = await fetchJsonWithStatus<{
        errcode?: number | string;
        status?: string;
        client_id?: string;
        client_secret?: string;
        fail_reason?: string;
      }>(this.fetchImpl, `${base}/app/registration/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_code: deviceCode }),
        stage: "qr.poll",
        signal: attempt.controller.signal,
      });
      if (!polled || isNonZeroCode(polled.errcode)) {
        throw new ProvisionFailure(
          "provider_rejected",
          "qr.poll",
          "钉钉扫码状态查询被拒绝",
          "请点击「刷新二维码」重试。",
          { ...(safeProviderCode(polled?.errcode) ? { providerCode: safeProviderCode(polled?.errcode) } : {}) },
        );
      }
      const st = polled.status?.toUpperCase();
      if (st === "SUCCESS") {
        const clientId = polled.client_id?.trim() ?? "";
        const clientSecret = polled.client_secret?.trim() ?? "";
        if (!clientId || !clientSecret) {
          throw new ProvisionFailure(
            "credentials_invalid",
            "qr.poll",
            "钉钉扫码结果缺少应用标识",
            "请刷新二维码重新授权，或改用手动填写凭证。",
          );
        }
        return {
          kind: "dingtalk",
          label: "钉钉",
          endpoint: `dingtalk://app/${clientId}`,
          accountHint: clientId.slice(0, ACCOUNT_HINT_MAX_CHARS),
          note: "钉钉扫码快速接入 · Stream 长连接双向收发",
          credentials: {
            kind: "dingtalk",
            clientId,
            clientSecret,
          },
        };
      }
      if (st === "EXPIRED") {
        throw new ProvisionFailure("expired", "qr.poll", "二维码已过期，请重新生成", "点击「刷新二维码」即可重新扫码。");
      }
      if (st === "FAIL") {
        throw new ProvisionFailure(
          "provider_rejected",
          "qr.poll",
          safeErrorText(polled.fail_reason, "钉钉拒绝了此次创建"),
          "请确认当前钉钉账号具备创建机器人应用权限后重试。",
          { providerCode: "FAIL" },
        );
      }
    }
    throw new ProvisionFailure("expired", "qr.poll", "二维码已过期，请重新生成", "点击「刷新二维码」即可重新扫码。");
  }
}
