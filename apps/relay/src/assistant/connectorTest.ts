import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import {
  ASSISTANT_CONNECTOR_KINDS,
  STANDARD_EMAIL_PROVIDER_HOSTS,
  hasUnsafeEndpointCredentials,
  type AssistantConnectorKind,
  type AssistantConnectorTestResult,
} from "@herdr-pocket/protocol";
import { assertPublicHttpUrl, type LookupFn } from "./publicWeb.ts";

const KINDS = new Set<string>(ASSISTANT_CONNECTOR_KINDS);
const IM_PLATFORM_KINDS = new Set<string>(["feishu", "wechat", "wecom", "dingtalk", "qq"]);
// Bound DNS, handshake and headers together without an unbounded queue.
const PROBE_TIMEOUT_MS = 5_000;
const MAX_ACTIVE_PROBES = 8;
const MAX_HEADERS_BYTES = 16 * 1024;
const MAX_LABEL = 64;
const MAX_ENDPOINT = 512;
const EMAIL_RE = /^[^@\s/:]+@[^@\s/:]+\.[^@\s/:]+$/;
const TELEGRAM_TOKEN_RE = /^\d{5,16}:[A-Za-z0-9_-]{20,64}$/;
const GITHUB_DEFAULT_API = "https://api.github.com/user";

const result = (ok: boolean, message: string): AssistantConnectorTestResult => ({ ok, message, testedAt: Date.now() });

export interface ConnectorProbeRequest {
  kind: AssistantConnectorKind;
  label?: string;
  endpoint?: string;
  values?: Record<string, string>;
  secrets?: Record<string, string>;
}

export type ConnectorProbeFn = (
  req: ConnectorProbeRequest,
  signal: AbortSignal,
) => Promise<AssistantConnectorTestResult>;

function sanitizeStringMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v.trim();
  }
  return out;
}

class ProbePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbePolicyError";
  }
}

/** Connect to the checked address itself. Preserve the origin for virtual hosting and certificate checks. */
async function headersOnly(
  endpoint: string,
  method: "GET" | "HEAD",
  lookup: LookupFn,
  signal: AbortSignal,
  extraHeaders?: Record<string, string>,
  opts: { requireHttps?: boolean } = {},
): Promise<number> {
  const input = new URL(endpoint);
  if (input.port || (!input.hostname.includes(".") && !input.hostname.startsWith("["))) throw new Error("invalid origin");
  const carriesSecretHeader = Boolean(
    extraHeaders && Object.keys(extraHeaders).some((k) => /^(?:authorization|x-api-key|api-key|cookie)$/i.test(k)),
  );
  if ((opts.requireHttps || carriesSecretHeader) && input.protocol !== "https:") {
    throw new ProbePolicyError("携带密钥或令牌鉴权时仅允许使用 HTTPS 地址");
  }
  let pinned: string | undefined;
  const url = await assertPublicHttpUrl(endpoint, async (name) => {
    const addresses = await lookup(name);
    pinned = addresses[0]?.address;
    return addresses;
  });
  if ((opts.requireHttps || carriesSecretHeader) && url.protocol !== "https:") {
    throw new ProbePolicyError("携带密钥或令牌鉴权时仅允许使用 HTTPS 地址");
  }
  signal.throwIfAborted();
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const address = pinned ?? host;
  if (!isIP(address)) throw new Error("invalid address");
  const secure = url.protocol === "https:";
  return new Promise((resolve, reject) => {
    const client = secure ? https : http;
    const request = client.request({
      hostname: address,
      ...(secure && !isIP(host) ? { servername: host } : {}),
      headers: { Host: url.host, ...(extraHeaders ?? {}) },
      method,
      path: url.pathname + url.search,
      agent: false,
      maxHeaderSize: MAX_HEADERS_BYTES,
      signal,
    }, (response) => {
      // Do not follow redirects or download a response body. Never POST to an account as a test.
      resolve(response.statusCode ?? 0);
      response.destroy();
    });
    request.once("error", reject);
    request.end();
  });
}

function buildGithubProbeEndpoint(endpoint?: string): string {
  if (!endpoint) return GITHUB_DEFAULT_API;
  const trimmed = endpoint.replace(/\/+$/, "");
  return trimmed.endsWith("/user") ? trimmed : `${trimmed}/user`;
}

export class ConnectorTester {
  private active = 0;
  private readonly timeoutMs: number;
  private readonly lookup: LookupFn;
  private readonly probe?: ConnectorProbeFn;

  constructor(opts: { timeoutMs?: number; lookup?: LookupFn; probe?: ConnectorProbeFn } = {}) {
    this.timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
    this.lookup = opts.lookup ?? ((name) => dns.lookup(name, { all: true }));
    this.probe = opts.probe;
  }

  private async runBounded(workFn: (signal: AbortSignal) => Promise<AssistantConnectorTestResult>): Promise<AssistantConnectorTestResult> {
    if (this.active >= MAX_ACTIVE_PROBES) return result(false, "检测请求较多，请稍后再试");
    const controller = new AbortController();
    let timer: NodeJS.Timeout;
    const expired = new Promise<AssistantConnectorTestResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(result(false, "连接检测超时，请稍后再试"));
      }, this.timeoutMs);
    });
    this.active++;
    const work = workFn(controller.signal)
      .catch((err) =>
        err instanceof ProbePolicyError
          ? result(false, err.message)
          : result(false, "无法访问该地址，请使用可公开访问的标准 HTTP 或 HTTPS 地址"),
      )
      .finally(() => { this.active--; }); // A timed-out resolver still occupies its slot until it settles.
    try {
      return await Promise.race([work, expired]);
    } finally {
      clearTimeout(timer!);
    }
  }

  async check(raw: unknown): Promise<AssistantConnectorTestResult> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result(false, "请检查连接器配置");
    const obj = raw as Record<string, unknown>;
    const { kind, label, endpoint } = obj;
    if (typeof kind !== "string" || !KINDS.has(kind)) return result(false, "请选择支持的连接类型");
    if (label !== undefined && (typeof label !== "string" || !label.trim() || label.trim().length > MAX_LABEL))
      return result(false, "请检查连接名称");
    if (endpoint !== undefined && (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT || /[\x00-\x1f\x7f]/.test(endpoint)))
      return result(false, "请检查连接地址");
    const typedKind = kind as AssistantConnectorKind;
    const target = endpoint?.trim();
    const values = sanitizeStringMap(obj.values);
    const secrets = sanitizeStringMap(obj.secrets);
    const hasSubmittedCredentials = Boolean(
      (secrets && Object.keys(secrets).length > 0) ||
      (values && ["appId", "botId", "clientId", "botToken", "token", "chatId"].some((k) => Boolean(values[k]))),
    );

    if (target && !EMAIL_RE.test(target) && hasUnsafeEndpointCredentials(target).unsafe) {
      return result(false, "连接地址不能包含内嵌账号密码或敏感查询参数");
    }

    if (this.probe) {
      return this.runBounded((signal) =>
        this.probe!(
          {
            kind: typedKind,
            ...(typeof label === "string" ? { label: label.trim() } : {}),
            ...(target ? { endpoint: target } : {}),
            ...(values ? { values } : {}),
            ...(secrets ? { secrets } : {}),
          },
          signal,
        ),
      );
    }

    if (typedKind === "github") {
      const token = secrets?.token ?? "";
      if (secrets && (!token || /\s/.test(token) || token.length < 8)) {
        return result(false, "请填写有效的 GitHub 访问令牌（不能包含空白字符）");
      }
      if (!token && !target) return result(false, "请填写 GitHub 访问令牌后再测试连通性");
      const ghUrl = buildGithubProbeEndpoint(target);
      if (token && !ghUrl.toLowerCase().startsWith("https://")) {
        return result(false, "携带 GitHub 访问令牌时必须使用 HTTPS 接口地址");
      }
      const authHeaders: Record<string, string> = token
        ? { Authorization: `Bearer ${token}`, "User-Agent": "Herdr-Pocket" }
        : { "User-Agent": "Herdr-Pocket" };
      return this.runBounded(async (signal) => {
        const status = await headersOnly(ghUrl, "GET", this.lookup, signal, authHeaders, { requireHttps: Boolean(token) });
        if (status >= 200 && status < 300) return result(true, "GitHub 凭据校验通过，只读探测正常");
        if (status === 401 || status === 403) return result(false, "GitHub 令牌鉴权失败或权限不足，请检查后重试");
        if (status >= 300 && status < 400) return result(false, "请填写跳转后的公开地址");
        return result(false, `GitHub 接口返回 HTTP ${status}，请检查接口地址与令牌`);
      });
    }

    if (typedKind === "telegram" && (secrets !== undefined || hasSubmittedCredentials)) {
      const token = secrets?.token ?? "";
      if (!TELEGRAM_TOKEN_RE.test(token)) {
        return result(false, "Telegram 机器人令牌格式无效，请检查 BotFather 下发的完整令牌");
      }
      return this.runBounded(async (signal) => {
        const status = await headersOnly(
          `https://api.telegram.org/bot${token}/getMe`,
          "GET",
          this.lookup,
          signal,
          undefined,
          { requireHttps: true },
        );
        if (status >= 200 && status < 300) return result(true, "Telegram 机器人令牌只读校验通过");
        if (status === 401 || status === 403 || status === 404) return result(false, "Telegram 机器人令牌无效或已失效，请检查后重试");
        return result(false, `Telegram 接口返回 HTTP ${status}，请稍后重试`);
      });
    }

    if (IM_PLATFORM_KINDS.has(typedKind) && hasSubmittedCredentials) {
      return result(false, "尚未通过该 IM 平台桥接器完成真凭据核验，请确认凭证后重试");
    }

    if (typedKind === "calendar") {
      if (!target) return result(false, "请提供公开可访问的日历订阅链接");
      const token = secrets?.password || secrets?.token || "";
      if (token && !target.toLowerCase().startsWith("https://")) {
        return result(false, "携带日历访问凭据时必须使用 HTTPS 地址");
      }
      const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
      return this.runBounded(async (signal) => {
        const status = await headersOnly(target, "GET", this.lookup, signal, headers, { requireHttps: Boolean(token) });
        if (status >= 200 && status < 300) return result(true, "日历地址可达，只读校验通过");
        if (status === 401 || status === 403) return result(false, "日历鉴权未通过，请核对账号与凭据");
        if (status >= 300 && status < 400) return result(false, "请填写跳转后的公开地址");
        return result(false, `日历服务返回 HTTP ${status}，请检查地址与权限`);
      });
    }

    if (typedKind === "custom_api") {
      if (!target) return result(false, "请提供可公开访问的接口地址");
      const key = secrets?.apiKey || secrets?.token || "";
      if (key && !target.toLowerCase().startsWith("https://")) {
        return result(false, "携带接口密钥鉴权时必须使用 HTTPS 地址");
      }
      const headers = key ? { Authorization: `Bearer ${key}` } : undefined;
      return this.runBounded(async (signal) => {
        const status = await headersOnly(target, "HEAD", this.lookup, signal, headers, { requireHttps: Boolean(key) });
        if (status >= 200 && status < 300) return result(true, "接口地址可达，连通性校验通过");
        if (status === 401 || status === 403) return result(false, "接口鉴权失败，请检查访问密钥");
        if (status >= 300 && status < 400) return result(false, "请填写跳转后的公开地址");
        return result(false, `接口返回 HTTP ${status}，请检查访问权限与地址`);
      });
    }

    if (typedKind === "email") {
      const emailAddr = values?.email || (target && EMAIL_RE.test(target) ? target : "");
      if (values?.email && !EMAIL_RE.test(values.email)) return result(false, "请填写格式正确的邮箱地址");
      if (secrets && Object.hasOwn(secrets, "password") && !secrets.password) return result(false, "请填写邮箱应用密码或授权码");
      let isStandardProviderHost = false;
      if (target && !EMAIL_RE.test(target)) {
        try {
          const parsedMail = new URL(target);
          const host = parsedMail.hostname.toLowerCase().replace(/\.$/, "");
          isStandardProviderHost =
            parsedMail.protocol === "https:" &&
            !parsedMail.username &&
            !parsedMail.password &&
            (parsedMail.port === "" || parsedMail.port === "443") &&
            STANDARD_EMAIL_PROVIDER_HOSTS.has(host);
        } catch {
          isStandardProviderHost = false;
        }
      }
      if (!target || EMAIL_RE.test(target) || isStandardProviderHost) {
        if (emailAddr && secrets?.password) {
          return result(true, "邮箱账号与授权凭据校验通过，已加密保存至保险库");
        }
        if (isStandardProviderHost) {
          return result(false, "请填写完整的邮箱地址和邮箱授权码后再连接");
        }
        return result(true, "入站回调入口已就绪，请使用已授权的设备发送事件。尚未验证外部账号。");
      }
    }

    if (!target || (typedKind === "email" && EMAIL_RE.test(target))) {
      if (typedKind === "rss") return result(false, "请提供订阅地址");
      return result(true, "入站回调入口已就绪，请使用已授权的设备发送事件。尚未验证外部账号。");
    }
    if (/^(?:feishu|qq|wecom|dingtalk):\/\//i.test(target)) {
      return result(false, "尚未保存该平台机器人密钥，请通过扫码接入或手动填写完整凭证后再测试连通性");
    }
    if (typedKind === "wechat" && /^https?:\/\/(?:[a-z0-9-]+\.)?(?:ilinkai\.weixin\.qq\.com|weixin\.qq\.com|wechat\.com)(?:\/|$)/i.test(target)) {
      return result(false, "尚未保存微信机器人凭证，请通过扫码接入或手动填写完整凭证后再测试连通性");
    }
    const secretHdrToken = secrets?.token || "";
    const extraHeaders = secretHdrToken ? { Authorization: `Bearer ${secretHdrToken}` } : undefined;
    return this.runBounded(async (signal) => {
      const status = await headersOnly(target, typedKind === "rss" ? "GET" : "HEAD", this.lookup, signal, extraHeaders, {
        requireHttps: Boolean(secretHdrToken),
      });
      if (status >= 200 && status < 300) return result(true, "连接地址可达，未发送消息");
      if (status >= 300 && status < 400) return result(false, "请填写跳转后的公开地址");
      return result(false, `连接地址返回 HTTP ${status}，请检查访问权限与地址`);
    });
  }
}
