import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import {
  ASSISTANT_CONNECTOR_KINDS,
  type AssistantConnectorKind,
  type AssistantConnectorTestResult,
} from "@herdr-pocket/protocol";
import { assertPublicHttpUrl, type LookupFn } from "./plugins.ts";

const KINDS = new Set<string>(ASSISTANT_CONNECTOR_KINDS);
// Bound DNS, handshake and headers together without an unbounded queue.
const PROBE_TIMEOUT_MS = 5_000;
const MAX_ACTIVE_PROBES = 8;
const MAX_HEADERS_BYTES = 16 * 1024;
const MAX_LABEL = 64;
const MAX_ENDPOINT = 512;
const EMAIL_RE = /^[^@\s/:]+@[^@\s/:]+\.[^@\s/:]+$/;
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

/** Connect to the checked address itself. Preserve the origin for virtual hosting and certificate checks. */
async function headersOnly(
  endpoint: string,
  method: "GET" | "HEAD",
  lookup: LookupFn,
  signal: AbortSignal,
  extraHeaders?: Record<string, string>,
): Promise<number> {
  const input = new URL(endpoint);
  if (input.port || (!input.hostname.includes(".") && !input.hostname.startsWith("["))) throw new Error("invalid origin");
  let pinned: string | undefined;
  const url = await assertPublicHttpUrl(endpoint, async (name) => {
    const addresses = await lookup(name);
    pinned = addresses[0]?.address;
    return addresses;
  });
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
      .catch(() => result(false, "无法访问该地址，请使用可公开访问的标准 HTTP 或 HTTPS 地址"))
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

    if (this.probe) {
      return this.runBounded((signal) =>
        this.probe!({ kind: typedKind, ...(typeof label === "string" ? { label: label.trim() } : {}), ...(target ? { endpoint: target } : {}), ...(values ? { values } : {}), ...(secrets ? { secrets } : {}) }, signal),
      );
    }

    if (typedKind === "github") {
      const token = secrets?.token ?? "";
      if (secrets && (!token || /\s/.test(token) || token.length < 8)) {
        return result(false, "请填写有效的 GitHub 访问令牌（不能包含空白字符）");
      }
      if (!token && !target) {
        return result(false, "请填写 GitHub 访问令牌后再测试连通性");
      }
      const ghUrl = buildGithubProbeEndpoint(target);
      const authHeaders: Record<string, string> = token
        ? { Authorization: `Bearer ${token}`, "User-Agent": "Herdr-Pocket" }
        : { "User-Agent": "Herdr-Pocket" };
      return this.runBounded(async (signal) => {
        const status = await headersOnly(ghUrl, "GET", this.lookup, signal, authHeaders);
        if (status >= 200 && status < 300) return result(true, "GitHub 凭据校验通过，只读探测正常");
        if (status === 401 || status === 403) return result(false, "GitHub 令牌鉴权失败或权限不足，请检查后重试");
        if (status >= 300 && status < 400) return result(false, "请填写跳转后的公开地址");
        return result(false, `GitHub 接口返回 HTTP ${status}，请检查接口地址与令牌`);
      });
    }

    if (typedKind === "calendar") {
      if (!target) return result(false, "请提供公开可访问的日历订阅或 CalDAV 地址");
      const token = secrets?.password || secrets?.token || "";
      const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
      return this.runBounded(async (signal) => {
        const status = await headersOnly(target, "HEAD", this.lookup, signal, headers);
        if (status >= 200 && status < 300) return result(true, "日历地址可达，只读校验通过");
        if (status === 401 || status === 403) return result(false, "日历鉴权未通过，请核对账号与凭据");
        if (status >= 300 && status < 400) return result(false, "请填写跳转后的公开地址");
        return result(false, `日历服务返回 HTTP ${status}，请检查地址与权限`);
      });
    }

    if (typedKind === "custom_api") {
      if (!target) return result(false, "请提供可公开访问的接口地址");
      const key = secrets?.apiKey || secrets?.token || "";
      const headers = key ? { Authorization: `Bearer ${key}` } : undefined;
      return this.runBounded(async (signal) => {
        const status = await headersOnly(target, "HEAD", this.lookup, signal, headers);
        if (status >= 200 && status < 300) return result(true, "接口地址可达，连通性校验通过");
        if (status === 401 || status === 403) return result(false, "接口鉴权失败，请检查访问密钥");
        if (status >= 300 && status < 400) return result(false, "请填写跳转后的公开地址");
        return result(false, `接口返回 HTTP ${status}，请检查访问权限与地址`);
      });
    }

    if (typedKind === "email") {
      const emailAddr = values?.email || (target && EMAIL_RE.test(target) ? target : "");
      if (values?.email && !EMAIL_RE.test(values.email)) {
        return result(false, "请填写格式正确的邮箱地址");
      }
      if (secrets && Object.hasOwn(secrets, "password") && !secrets.password) {
        return result(false, "请填写邮箱应用密码或授权码");
      }
      if (!target || EMAIL_RE.test(target)) {
        if (emailAddr && secrets?.password) {
          return result(true, "邮箱账号与授权凭据格式校验通过，已加密保存至保险库");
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
    return this.runBounded(async (signal) => {
      const status = await headersOnly(target, typedKind === "rss" ? "GET" : "HEAD", this.lookup, signal);
      if (status >= 200 && status < 300) return result(true, "连接地址可达，未发送消息");
      if (status >= 300 && status < 400) return result(false, "请填写跳转后的公开地址");
      return result(false, `连接地址返回 HTTP ${status}，请检查访问权限与地址`);
    });
  }
}
