import { randomUUID } from "node:crypto";
import type { AssistantConnectorConfig, AssistantConnectorKind } from "@herdr-pocket/protocol";

export const SOCIAL_QR_PLATFORMS = ["wechat", "feishu", "wecom", "dingtalk"] as const;
export type SocialQrPlatform = (typeof SOCIAL_QR_PLATFORMS)[number];

export type SocialProvisionStatus =
  | "starting"
  | "pending"
  | "scanned"
  | "slow_down"
  | "connected"
  | "failed"
  | "cancelled"
  | "expired";

export interface SocialProvisionAttemptView {
  id: string;
  platform: SocialQrPlatform;
  status: SocialProvisionStatus;
  /** Verified platform QR target URL; encoded to PNG locally by the client UI. */
  qrUrl?: string;
  /** Human-friendly scanning instruction. */
  instruction: string;
  /** Optional status detail shown under the QR code. */
  statusText?: string;
  expiresAt: number;
  createdAt: number;
  error?: string;
  connectorId?: string;
  connectorLabel?: string;
}

export interface ProvisionedConnectorPayload {
  kind: AssistantConnectorKind;
  label: string;
  endpoint?: string;
  accountHint?: string;
  note: string;
}

export interface SocialProvisionDeps {
  onConnected: (payload: ProvisionedConnectorPayload, actor: string) => Promise<AssistantConnectorConfig>;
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

const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_ATTEMPTS = 6;
const HTTP_TIMEOUT_MS = 15_000;
const WECHAT_LONG_POLL_TIMEOUT_MS = 35_000;

const INSTRUCTIONS: Record<SocialQrPlatform, string> = {
  wechat: "用手机微信扫一扫，确认授权后自动接入私人助理。",
  feishu: "用手机飞书 / Lark 扫一扫，按提示确认创建机器人应用，完成后自动接入。",
  wecom: "用企业微信扫一扫，确认创建智能机器人，完成后自动接入。",
  dingtalk: "用手机钉钉扫一扫，确认授权机器人应用，完成后自动接入。",
};

const FEISHU_REGISTRATION_PATH = "/oauth/v1/app/registration";

export function isSocialQrPlatform(value: unknown): value is SocialQrPlatform {
  return typeof value === "string" && (SOCIAL_QR_PLATFORMS as readonly string[]).includes(value);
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

function safeErrorText(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const clean = msg.replace(/[\r\n]+/g, " ").trim();
  if (!clean || /secret|token|password|authorization/i.test(clean)) return fallback;
  return clean.slice(0, 160);
}

async function fetchJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; timeoutMs?: number; signal: AbortSignal },
): Promise<T> {
  const signal = AbortSignal.any([init.signal, AbortSignal.timeout(init.timeoutMs ?? HTTP_TIMEOUT_MS)]);
  const res = await fetchImpl(url, {
    method: init.method,
    headers: { accept: "application/json", ...init.headers },
    ...(init.body !== undefined ? { body: init.body } : {}),
    redirect: "error",
    signal,
  });
  if (!res.ok) {
    throw new Error(`上游扫码服务返回 HTTP ${res.status}`);
  }
  return (await res.json()) as T;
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

/**
 * Pure-HTTPS QR quick-connect provisioner for Chinese & enterprise IM channels.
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
  async beginReady(platform: SocialQrPlatform, actor = "user", waitMs = 6_000): Promise<SocialProvisionAttemptView> {
    const attempt = this.createAttempt(platform, actor);
    await Promise.race([
      attempt.qrReady,
      new Promise<void>((resolve) => setTimeout(resolve, waitMs)),
    ]);
    return this.toView(attempt);
  }

  private createAttempt(platform: SocialQrPlatform, actor: string): InternalAttempt {
    this.evict();
    const createdAt = this.now();
    const id = `sp_${randomUUID().slice(0, 12)}`;
    let resolveQrReady!: () => void;
    const qrReady = new Promise<void>((resolve) => {
      resolveQrReady = resolve;
    });
    const attempt: InternalAttempt = {
      id,
      platform,
      status: "starting",
      instruction: INSTRUCTIONS[platform],
      statusText: "正在向平台申请二维码…",
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      actor,
      controller: new AbortController(),
      qrReady,
      resolveQrReady,
    };
    this.attempts.set(id, attempt);
    void this.run(attempt);
    return attempt;
  }

  poll(id: string): SocialProvisionAttemptView | null {
    const attempt = this.attempts.get(id);
    if (!attempt) return null;
    if (this.isOpen(attempt) && this.now() > attempt.expiresAt) {
      attempt.status = "expired";
      attempt.statusText = "二维码已过期，请重新生成";
      attempt.controller.abort();
    }
    return this.toView(attempt);
  }

  cancel(id: string): SocialProvisionAttemptView | null {
    const attempt = this.attempts.get(id);
    if (!attempt) return null;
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
    return a.status === "starting" || a.status === "pending" || a.status === "scanned" || a.status === "slow_down";
  }

  private intervalMs(platformMs: number): number {
    if (this.deps.pollIntervalOverrideMs !== undefined) return Math.max(1, this.deps.pollIntervalOverrideMs);
    return Math.min(Math.max(platformMs, 1000), 10_000);
  }

  private evict(): void {
    const now = this.now();
    for (const [id, attempt] of this.attempts) {
      const done =
        attempt.status === "connected" ||
        attempt.status === "cancelled" ||
        attempt.status === "failed" ||
        attempt.status === "expired";
      if ((done && now - attempt.createdAt > 60_000) || now > attempt.expiresAt + 60_000) {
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
      ...(a.qrUrl ? { qrUrl: a.qrUrl } : {}),
      instruction: a.instruction,
      ...(a.statusText ? { statusText: a.statusText } : {}),
      expiresAt: a.expiresAt,
      createdAt: a.createdAt,
      ...(a.error ? { error: a.error } : {}),
      ...(a.connectorId ? { connectorId: a.connectorId } : {}),
      ...(a.connectorLabel ? { connectorLabel: a.connectorLabel } : {}),
    };
  }

  private async run(attempt: InternalAttempt): Promise<void> {
    try {
      let payload: ProvisionedConnectorPayload;
      if (attempt.platform === "wechat") payload = await this.runWechat(attempt);
      else if (attempt.platform === "feishu") payload = await this.runFeishu(attempt);
      else if (attempt.platform === "wecom") payload = await this.runWecom(attempt);
      else payload = await this.runDingtalk(attempt);

      if (attempt.status === "cancelled" || attempt.controller.signal.aborted) return;
      const saved = await this.deps.onConnected(payload, attempt.actor);
      attempt.connectorId = saved.id;
      attempt.connectorLabel = saved.label;
      attempt.status = "connected";
      attempt.statusText = `已成功接入「${saved.label}」`;
    } catch (err) {
      if (attempt.status === "cancelled" || attempt.status === "expired" || attempt.controller.signal.aborted) return;
      attempt.status = "failed";
      attempt.error = safeErrorText(err, "扫码接入失败，请重试或改用手动凭证");
      attempt.statusText = attempt.error;
    } finally {
      attempt.resolveQrReady();
    }
  }

  private async runWechat(attempt: InternalAttempt): Promise<ProvisionedConnectorPayload> {
    const base = "https://ilinkai.weixin.qq.com/";
    const begun = await fetchJson<{
      qrcode?: string;
      qrcode_img_content?: string;
      errcode?: number;
      ret?: number;
    }>(this.fetchImpl, `${base}ilink/bot/get_bot_qrcode?bot_type=3`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ local_token_list: [] }),
      signal: attempt.controller.signal,
    });
    if ((begun.errcode && begun.errcode !== 0) || (begun.ret && begun.ret !== 0)) {
      throw new Error("微信服务暂未开放当前二维码申请，请稍后重试");
    }
    const qrcode = typeof begun.qrcode === "string" ? begun.qrcode.trim() : "";
    const qrUrl = pinHttpsHost(begun.qrcode_img_content, ["weixin.qq.com", "wechat.com"], { allowSubdomains: true });
    if (!qrcode || !qrUrl) {
      throw new Error("微信服务未返回有效二维码链接");
    }
    attempt.qrUrl = qrUrl;
    attempt.status = "pending";
    attempt.statusText = "等待手机微信扫码…";
    attempt.expiresAt = this.now() + 5 * 60_000;
    attempt.resolveQrReady();

    let pollBase = base;
    while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
      const statusRes = await fetchJson<{
        status?: string;
        baseurl?: string;
        ilink_user_id?: string;
        bot_id?: string;
      }>(this.fetchImpl, `${pollBase}ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`, {
        method: "GET",
        timeoutMs: WECHAT_LONG_POLL_TIMEOUT_MS,
        signal: attempt.controller.signal,
      });
      const st = statusRes.status;
      if (st === "confirmed") {
        const verifiedBase = pinHttpsHost(statusRes.baseurl, ["weixin.qq.com", "wechat.com"], {
          allowSubdomains: true,
        });
        const hint = (statusRes.ilink_user_id || statusRes.bot_id || "微信扫码账号").slice(0, 48);
        return {
          kind: "wechat",
          label: "微信",
          endpoint: verifiedBase ?? base,
          accountHint: hint,
          note: "微信扫码快速接入 · 自动汇总私信与提醒",
        };
      }
      if (st === "scaned" || st === "scaned_but_redirect") {
        attempt.status = "scanned";
        attempt.statusText = "已扫码，请在手机微信上点击确认";
        const redirected = pinHttpsHost(statusRes.baseurl, ["weixin.qq.com", "wechat.com"], {
          allowSubdomains: true,
        });
        if (redirected) pollBase = redirected.endsWith("/") ? redirected : `${redirected}/`;
      } else if (st === "expired") {
        attempt.status = "expired";
        attempt.statusText = "二维码已过期，请重新生成";
        throw new Error("二维码已过期");
      }
      await sleepAbortable(this.intervalMs(1500), attempt.controller.signal);
    }
    attempt.status = "expired";
    throw new Error("二维码已过期");
  }

  private async runFeishu(attempt: InternalAttempt): Promise<ProvisionedConnectorPayload> {
    let baseUrl = "https://accounts.feishu.cn";
    const form = new URLSearchParams({
      action: "begin",
      archetype: "PersonalAgent",
      auth_method: "client_secret",
      request_user_info: "open_id",
    });
    const begun = await fetchJson<{
      device_code?: string;
      verification_uri_complete?: string;
      expires_in?: number;
      expire_in?: number;
      interval?: number;
      error?: string;
    }>(this.fetchImpl, `${baseUrl}${FEISHU_REGISTRATION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: attempt.controller.signal,
    });
    const deviceCode = typeof begun.device_code === "string" ? begun.device_code.trim() : "";
    const verifiedUri = pinHttpsHost(begun.verification_uri_complete, ["feishu.cn", "larksuite.com"], {
      allowSubdomains: true,
    });
    if (!deviceCode || !verifiedUri) {
      throw new Error("飞书注册服务未返回完整二维码信息");
    }
    const qrTarget = new URL(verifiedUri);
    qrTarget.searchParams.set("name", "Herdr Pocket 助理");
    qrTarget.searchParams.set("desc", "在飞书里直接对话的私人 AI 助理");
    attempt.qrUrl = qrTarget.href;
    attempt.status = "pending";
    attempt.statusText = "等待手机飞书扫码确认…";
    attempt.expiresAt = this.now() + Math.max(60, begun.expires_in ?? begun.expire_in ?? 300) * 1000;
    attempt.resolveQrReady();
    let pollMs = this.intervalMs((begun.interval ?? 5) * 1000);

    while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
      await sleepAbortable(pollMs, attempt.controller.signal);
      const polled = await fetchJson<{
        client_id?: string;
        client_secret?: string;
        error?: string;
        user_info?: { tenant_brand?: string; open_id?: string };
      }>(this.fetchImpl, `${baseUrl}${FEISHU_REGISTRATION_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ action: "poll", device_code: deviceCode }).toString(),
        signal: attempt.controller.signal,
      });
      if (polled.user_info?.tenant_brand === "lark" && baseUrl !== "https://accounts.larksuite.com") {
        baseUrl = "https://accounts.larksuite.com";
      }
      if (polled.client_id && polled.client_secret) {
        const isLark = polled.user_info?.tenant_brand === "lark";
        return {
          kind: "feishu",
          label: isLark ? "Lark" : "飞书",
          endpoint: `feishu://${isLark ? "lark" : "feishu"}/${polled.client_id}`,
          accountHint: polled.client_id,
          note: "飞书扫码创建机器人 · 长连接免公网地址",
        };
      }
      if (polled.error === "slow_down") {
        attempt.status = "slow_down";
        pollMs = Math.min(pollMs + 2000, 10_000);
      } else if (polled.error === "access_denied") {
        throw new Error("已在手机端拒绝本次接入");
      } else if (polled.error === "expired_token") {
        attempt.status = "expired";
        throw new Error("二维码已过期");
      }
    }
    attempt.status = "expired";
    throw new Error("二维码已过期");
  }

  private async runWecom(attempt: InternalAttempt): Promise<ProvisionedConnectorPayload> {
    const plat = process.platform === "win32" ? "2" : process.platform === "linux" ? "3" : "1";
    const genUrl = `https://work.weixin.qq.com/ai/qc/generate?source=herdr-pocket&plat=${plat}`;
    const begun = await fetchJson<{ data?: { scode?: string; auth_url?: string } }>(this.fetchImpl, genUrl, {
      method: "GET",
      signal: attempt.controller.signal,
    });
    const scode = begun.data?.scode?.trim() ?? "";
    const authUrl = pinHttpsHost(begun.data?.auth_url, ["work.weixin.qq.com"]);
    if (!scode || !authUrl) {
      throw new Error("企业微信二维码服务返回了无效数据");
    }
    attempt.qrUrl = authUrl;
    attempt.status = "pending";
    attempt.statusText = "等待企业微信扫码确认…";
    attempt.expiresAt = this.now() + 5 * 60_000;
    attempt.resolveQrReady();

    const pollUrl = `https://work.weixin.qq.com/ai/qc/query_result?scode=${encodeURIComponent(scode)}`;
    while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
      await sleepAbortable(this.intervalMs(3000), attempt.controller.signal);
      const polled = await fetchJson<{
        data?: { status?: string; bot_info?: { botid?: string; secret?: string } };
      }>(this.fetchImpl, pollUrl, {
        method: "GET",
        signal: attempt.controller.signal,
      });
      const st = polled.data?.status?.toLowerCase();
      if (st === "success") {
        const botId = polled.data?.bot_info?.botid?.trim() ?? "";
        const secret = polled.data?.bot_info?.secret?.trim() ?? "";
        if (!botId || !secret) throw new Error("企业微信扫码结果缺少机器人标识");
        return {
          kind: "wechat",
          label: "企业微信",
          endpoint: `wecom://bot/${botId}`,
          accountHint: botId,
          note: "企业微信扫码快速接入 · 智能机器人",
        };
      }
      if (st === "expired" || st === "timeout") {
        attempt.status = "expired";
        throw new Error("二维码已过期");
      }
      if (st === "fail" || st === "failed" || st === "error") {
        throw new Error("企业微信拒绝了此次创建");
      }
    }
    attempt.status = "expired";
    throw new Error("二维码已过期");
  }

  private async runDingtalk(attempt: InternalAttempt): Promise<ProvisionedConnectorPayload> {
    const base = "https://oapi.dingtalk.com";
    const init = await fetchJson<{ nonce?: string }>(this.fetchImpl, `${base}/app/registration/init`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "DING_DWS_CLAW" }),
      signal: attempt.controller.signal,
    });
    if (!init.nonce) throw new Error("钉钉扫码初始化失败");
    const begun = await fetchJson<{
      device_code?: string;
      verification_uri_complete?: string;
      expires_in?: number;
      interval?: number;
    }>(this.fetchImpl, `${base}/app/registration/begin`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: init.nonce }),
      signal: attempt.controller.signal,
    });
    const deviceCode = begun.device_code?.trim() ?? "";
    const qrUrl = pinHttpsHost(begun.verification_uri_complete, ["dingtalk.com"], { allowSubdomains: true });
    if (!deviceCode || !qrUrl) throw new Error("钉钉注册未返回有效二维码");
    attempt.qrUrl = qrUrl;
    attempt.status = "pending";
    attempt.statusText = "等待手机钉钉扫码确认…";
    attempt.expiresAt = this.now() + Math.max(60, begun.expires_in ?? 300) * 1000;
    attempt.resolveQrReady();
    const pollMs = this.intervalMs((begun.interval ?? 5) * 1000);

    while (!attempt.controller.signal.aborted && this.now() <= attempt.expiresAt) {
      await sleepAbortable(pollMs, attempt.controller.signal);
      const polled = await fetchJson<{
        status?: string;
        client_id?: string;
        client_secret?: string;
        fail_reason?: string;
      }>(this.fetchImpl, `${base}/app/registration/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_code: deviceCode }),
        signal: attempt.controller.signal,
      });
      const st = polled.status?.toUpperCase();
      if (st === "SUCCESS") {
        const clientId = polled.client_id?.trim() ?? "";
        const clientSecret = polled.client_secret?.trim() ?? "";
        if (!clientId || !clientSecret) throw new Error("钉钉扫码结果缺少应用标识");
        return {
          kind: "webhook",
          label: "钉钉",
          endpoint: `dingtalk://app/${clientId}`,
          accountHint: clientId,
          note: "钉钉扫码快速接入 · 机器人应用",
        };
      }
      if (st === "EXPIRED") {
        attempt.status = "expired";
        throw new Error("二维码已过期");
      }
      if (st === "FAIL") {
        throw new Error(polled.fail_reason || "钉钉拒绝了此次创建");
      }
    }
    attempt.status = "expired";
    throw new Error("二维码已过期");
  }
}
