import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { ASSISTANT_CONNECTOR_KINDS, type AssistantConnectorTestResult } from "@herdr-pocket/protocol";
import { assertPublicHttpUrl, type LookupFn } from "./plugins.ts";

const KINDS = new Set<string>(ASSISTANT_CONNECTOR_KINDS);
// This is a settings preview. Bound DNS, handshake and headers together, without an unbounded queue.
const PROBE_TIMEOUT_MS = 5_000;
const MAX_ACTIVE_PROBES = 8;
const MAX_HEADERS_BYTES = 16 * 1024;
const MAX_LABEL = 64;
const MAX_ENDPOINT = 512;
const result = (ok: boolean, message: string): AssistantConnectorTestResult => ({ ok, message, testedAt: Date.now() });

/** Connect to the checked address itself. Preserve the origin for virtual hosting and certificate checks. */
async function headersOnly(endpoint: string, feed: boolean, lookup: LookupFn, signal: AbortSignal): Promise<number> {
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
      headers: { Host: url.host },
      method: feed ? "GET" : "HEAD",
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

export class ConnectorTester {
  private active = 0;
  private readonly timeoutMs: number;
  private readonly lookup: LookupFn;

  constructor(opts: { timeoutMs?: number; lookup?: LookupFn } = {}) {
    this.timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
    this.lookup = opts.lookup ?? ((name) => dns.lookup(name, { all: true }));
  }

  async check(raw: unknown): Promise<AssistantConnectorTestResult> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result(false, "请检查连接器配置");
    const { kind, label, endpoint } = raw as Record<string, unknown>;
    if (typeof kind !== "string" || !KINDS.has(kind)) return result(false, "请选择支持的连接类型");
    if (label !== undefined && (typeof label !== "string" || !label.trim() || label.trim().length > MAX_LABEL))
      return result(false, "请检查连接名称");
    if (endpoint !== undefined && (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT || /[\x00-\x1f\x7f]/.test(endpoint)))
      return result(false, "请检查连接地址");
    const target = endpoint?.trim();
    if (!target || (kind === "email" && /^[^@\s/:]+@[^@\s/:]+\.[^@\s/:]+$/.test(target))) {
      if (kind === "rss") return result(false, "请提供订阅地址");
      return result(true, "入站回调入口已就绪，请使用已授权的设备发送事件。尚未验证外部账号。");
    }
    if (/^(?:feishu|qq|wecom|dingtalk):\/\//i.test(target)) {
      return result(false, "尚未保存该平台机器人密钥，请通过扫码接入或手动填写完整凭证后再测试连通性");
    }
    if (kind === "wechat" && /^https?:\/\/(?:[a-z0-9-]+\.)?(?:ilinkai\.weixin\.qq\.com|weixin\.qq\.com|wechat\.com)(?:\/|$)/i.test(target)) {
      return result(false, "尚未保存微信机器人凭证，请通过扫码接入或手动填写完整凭证后再测试连通性");
    }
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
    const work = headersOnly(target, kind === "rss", this.lookup, controller.signal).then((status) => {
      if (status >= 200 && status < 300) return result(true, "连接地址可达，未发送消息");
      if (status >= 300 && status < 400) return result(false, "请填写跳转后的公开地址");
      return result(false, `连接地址返回 HTTP ${status}，请检查访问权限与地址`);
    }).catch(() => result(false, "无法访问该地址，请使用可公开访问的标准 HTTP 或 HTTPS 地址"))
      .finally(() => { this.active--; }); // A timed-out resolver still occupies its slot until it settles.
    try {
      return await Promise.race([work, expired]);
    } finally {
      clearTimeout(timer!);
    }
  }
}
