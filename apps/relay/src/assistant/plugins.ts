import dns from "node:dns/promises";
import net from "node:net";
import type { AssistantPluginId, AssistantWebhookTool } from "@herdr-pocket/protocol";
import type { ToolDef } from "./llm.ts";
import {
  fetchWebpageSmart,
  formatWebSearchResponse,
  runWebSearch,
  type WebSearchConfig,
} from "./websearch.ts";

export type AssistantPluginMap = Record<AssistantPluginId, boolean>;

export const DEFAULT_PLUGINS: AssistantPluginMap = {
  herdr: true,
  uniflo: true,
  browser: false,
  workspace: false,
  webfetch: false,
  webhooks: false,
};

/** Tool names belonging to the `herdr` tool-pack plugin (mirrors `plugins/assistant/herdr/manifest.json`). */
export const HERDR_PLUGIN_TOOLS = new Set([
  "list_agents",
  "list_devices",
  "read_agent",
  "send_to_agent",
  "press_keys",
  "list_launchers",
  "create_agent",
  "interrupt_agent",
  "close_agent",
  "list_spaces",
  "create_space",
  "herdr_do",
  "costs",
]);

/** Tool names belonging to the `uniflo` tool-pack plugin (mirrors `plugins/assistant/uniflo/manifest.json`). */
export const UNIFLO_PLUGIN_TOOLS = new Set([
  "search_sessions",
  "list_sessions",
  "read_session",
  "resume_session",
  "usage",
]);

export const PLUGIN_READ_ONLY_TOOLS = new Set(["inspect_workspace", "web_search", "fetch_webpage", "browser_net"]);

const MAX_WEBHOOKS = 16;
const MAX_OUTPUT_CHARS = 8000;
const PRIVATE_HOST_SUFFIXES = [".local", ".internal", ".localhost", ".arpa", ".home.arpa"];

export function normalizePlugins(raw: unknown): AssistantPluginMap {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    herdr: obj.herdr !== false,
    uniflo: obj.uniflo !== false,
    browser: obj.browser === true,
    workspace: obj.workspace === true,
    webfetch: obj.webfetch === true,
    webhooks: obj.webhooks === true,
  };
}

export function serializePlugins(map: AssistantPluginMap): Partial<Record<AssistantPluginId, boolean>> {
  const out: Partial<Record<AssistantPluginId, boolean>> = {};
  if (!map.herdr) out.herdr = false;
  if (!map.uniflo) out.uniflo = false;
  for (const k of ["browser", "workspace", "webfetch", "webhooks"] as const) {
    if (map[k]) out[k] = true;
  }
  return out;
}

export function filterBuiltinToolsByPlugins(tools: readonly ToolDef[], plugins: AssistantPluginMap): ToolDef[] {
  return tools.filter((t) => {
    if (HERDR_PLUGIN_TOOLS.has(t.name) && !plugins.herdr) return false;
    if (UNIFLO_PLUGIN_TOOLS.has(t.name) && !plugins.uniflo) return false;
    return true;
  });
}

export function disabledBuiltinToolMessage(name: string, plugins: AssistantPluginMap): string | null {
  if (HERDR_PLUGIN_TOOLS.has(name) && !plugins.herdr) {
    return "Herdr 插件已关闭，请先在「设置 › 插件中心」启用。";
  }
  if (UNIFLO_PLUGIN_TOOLS.has(name) && !plugins.uniflo) {
    return "Uniflo 插件已关闭，请先在「设置 › 插件中心」启用。";
  }
  return null;
}

export function sanitizeWebhookId(raw: unknown, fallbackIndex = 1): string {
  const clean = typeof raw === "string"
    ? raw.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24)
    : "";
  return clean || `hook_${fallbackIndex}`;
}

export const SECRET_MASK = "••••••••";

export function normalizeWebhooks(
  raw: unknown,
  previous: AssistantWebhookTool[] = [],
): AssistantWebhookTool[] {
  if (!Array.isArray(raw)) return [];
  const prevById = new Map(previous.map((h) => [h.id, h] as const));
  const out: AssistantWebhookTool[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 48) : "";
    const description = typeof obj.description === "string" ? obj.description.trim().slice(0, 160) : "";
    const urlStr = typeof obj.url === "string" ? obj.url.trim() : "";
    if (!name || !urlStr) continue;
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const baseId = sanitizeWebhookId(obj.id || name, out.length + 1);
    let id = baseId;
    let suffix = 2;
    while (seen.has(id)) {
      const tag = `_${suffix++}`;
      id = `${baseId.slice(0, Math.min(20, Math.max(1, 24 - tag.length)))}${tag}`;
    }
    seen.add(id);
    const rawSecret = typeof obj.secretHeader === "string" ? obj.secretHeader.trim() : "";
    const secretHeader =
      rawSecret === SECRET_MASK
        ? prevById.get(id)?.secretHeader
        : rawSecret
          ? rawSecret.slice(0, 256)
          : undefined;
    out.push({
      id,
      name,
      description: description || `触发自定义 Webhook：${name}`,
      url: parsed.toString(),
      ...(secretHeader ? { secretHeader } : {}),
    });
    if (out.length >= MAX_WEBHOOKS) break;
  }
  return out;
}

export function maskWebhooks(list: AssistantWebhookTool[]): AssistantWebhookTool[] {
  return list.map((h) => ({
    ...h,
    ...(h.secretHeader ? { secretHeader: SECRET_MASK } : {}),
  }));
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val;
}

function isBlockedIpv4Int(n: number): boolean {
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && ((n >>> 8) & 0xff) === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv6Hextets(raw: string): number[] | null {
  let addr = raw;
  if (addr.includes(".")) {
    const lastColon = addr.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = ipv4ToInt(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = halves[0]!.split(":");
    if (groups.length !== 8) return null;
  }
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] || "";
  if (!ip) return true;

  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    if (n === null) return true;
    return isBlockedIpv4Int(n);
  }

  if (net.isIPv6(ip)) {
    const h = parseIpv6Hextets(ip);
    if (!h) return true;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
    // Unspecified (::/128), loopback (::1/128), and deprecated IPv4-compatible IPv6 (::/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return isBlockedIpv4Int(((h6 << 16) | h7) >>> 0);
    }
    // IPv4-translated IPv6 (::ffff:0:0:0/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
      return isBlockedIpv4Int(((h6 << 16) | h7) >>> 0);
    }
    // NAT64 well-known prefix (64:ff9b::/96) & local-use (64:ff9b:1::/48)
    if (h0 === 0x0064 && h1 === 0xff9b) {
      if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
        return isBlockedIpv4Int(((h6 << 16) | h7) >>> 0);
      }
      if (h2 === 0x0001) return true;
    }
    // Discard-only (100::/64)
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
    // 6to4 (2002::/16) carrying embedded IPv4
    if (h0 === 0x2002 && isBlockedIpv4Int(((h1 << 16) | h2) >>> 0)) return true;
    // Teredo (2001:0000::/32) carrying obfuscated IPv4
    if (h0 === 0x2001 && h1 === 0 && isBlockedIpv4Int((((h6 ^ 0xffff) << 16) | (h7 ^ 0xffff)) >>> 0)) return true;
    if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((h0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
    if ((h0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }

  return true;
}

export type LookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: LookupFn = (host) => dns.lookup(host, { all: true });

export async function assertPublicHttpUrl(rawUrl: string, lookup: LookupFn = defaultLookup): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw new Error("网址格式无效，需要以 http:// 或 https:// 开头");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("只支持 http 或 https 公开网址");
  }
  if (u.username || u.password) {
    throw new Error("不支持携带账号密码的网址");
  }
  const host = u.hostname.trim().toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host) throw new Error("缺少域名或主机名");
  if (host === "localhost" || PRIVATE_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error(`出于安全限制，不允许访问内网或本机地址（${host}）`);
  }
  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new Error(`出于安全限制，不允许访问内网或保留 IP（${host}）`);
    }
    return u;
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(host);
  } catch {
    throw new Error(`无法解析域名：${host}`);
  }
  if (!records.length) throw new Error(`域名没有返回有效地址：${host}`);
  for (const r of records) {
    if (isBlockedIp(r.address)) {
      throw new Error(`出于安全限制，目标域名解析到了内网或保留地址（${host} -> ${r.address}）`);
    }
  }
  return u;
}

export async function safeFetchPublic(
  rawUrl: string,
  init: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    lookup?: LookupFn;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<{ finalUrl: string; status: number; contentType: string; text: string }> {
  const fetchFn = init.fetchImpl ?? fetch;
  let current = await assertPublicHttpUrl(rawUrl, init.lookup);
  for (let hop = 0; hop <= 3; hop += 1) {
    const res = await fetchFn(current.toString(), {
      method: init.method ?? "GET",
      headers: init.headers,
      body: init.body,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc || hop === 3) {
        throw new Error(`网页重定向次数过多或缺少目标地址（HTTP ${res.status}）`);
      }
      const nextUrl = new URL(loc, current).toString();
      current = await assertPublicHttpUrl(nextUrl, init.lookup);
      continue;
    }
    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`请求失败（HTTP ${res.status}）：${text.slice(0, 160)}`);
    }
    return { finalUrl: current.toString(), status: res.status, contentType, text };
  }
  throw new Error("请求未完成");
}

export function htmlToPlainText(raw: string, contentType: string): string {
  const body = /html|xhtml/i.test(contentType)
    ? raw
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
        .replace(/<\/(p|div|li|tr|h[1-6]|section|article|br)\b[^>]*>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
    : raw;
  return body
    .replace(/\r/g, "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_OUTPUT_CHARS);
}

export function pluginToolDefs(plugins: AssistantPluginMap, webhooks: AssistantWebhookTool[]): ToolDef[] {
  const defs: ToolDef[] = [];

  if (plugins.browser) {
    defs.push(
      {
        name: "browser_act",
        description:
          "操作已授权开启 AI 浏览器插件的电脑内置跨平台 Chromium 浏览器（与当前助理会话绑定，不干扰其他终端）。" +
          "默认采用高密度纯文本模式省 token：用 snapshot（自动提取页面可读正文 [Readable Content] 与 @eN 交互元素，支持 scope='viewport'|'full_page'|'subtree'）直接读内容；click 和 scroll 强烈建议直接传 snapshotAfter=true，一次完成点击/翻页并拿回最新页面内容，省一半轮次。" +
          "如果打开动态网页/信息流（如推特、带开场动画的站点）首次快照还在加载或只看到推荐栏，不要看一眼就撤，接着等一下、scroll 或再 snapshot 直到正文出现；用户让你「看遍/详细看整个网站」时，逐个点开所有主要窗口、标签和分区读完再总结。除非确实需要看图片/视觉样式，绝不要用 screenshot 浪费 token。" +
          "可用 op：open/navigate/back/forward/reload、snapshot、click/dblclick/hover、fill/type/select/press/scroll、tabs、screenshot、handoff/takeover/resume/popout/finish。" +
          "遇到真正的登录框、密码输入、短信/扫码认证、支付或验证码时才触发 handoff，严禁绕过；普通的用户协议/隐私条款/Cookie/公告弹窗（如「同意」「接受」「我知道了」「关闭」）不是敏感验证，可直接 click 处理，不要无故 handoff。" +
          "若空间正处于等待接管（agentHandoff），而主人在本轮对话里明确让你直接操作/点击/不用他接管，请直接调用 resume 或对应 click 继续完成。",
        input_schema: {
          type: "object",
          properties: {
            device: { type: "string", description: "目标电脑名或 id；只有一台在线电脑时可省略" },
            spaceId: { type: "string", description: "浏览器空间 id；第一次 open 时自动创建" },
            page: { type: "string", description: "页签标识（如 p1）" },
            op: {
              type: "string",
              enum: [
                "open",
                "navigate",
                "back",
                "forward",
                "reload",
                "snapshot",
                "click",
                "dblclick",
                "hover",
                "fill",
                "type",
                "select",
                "press",
                "scroll",
                "tabs",
                "screenshot",
                "handoff",
                "takeover",
                "resume",
                "popout",
                "finish",
              ],
            },
            url: { type: "string" },
            target: { type: "string", description: "snapshot 返回的 @eN 引用、text=... 或 CSS 选择器" },
            value: { type: "string" },
            key: { type: "string" },
            deltaY: { type: "number" },
            scope: { type: "string", enum: ["viewport", "full_page", "subtree"], description: "snapshot 抓取范围，读长文/信息流可传 full_page" },
            extractText: { type: "boolean", description: "是否在 snapshot 中优先提取可读正文（默认 true）" },
            snapshotAfter: { type: "boolean", description: "scroll/click 后是否顺带返回一次新 snapshot，减少来回轮次" },
            label: { type: "string", description: "显示在虚拟光标旁的简短动作提示" },
            reason: { type: "string", description: "handoff 时说明需要协助的原因" },
            confirmed: { type: "boolean", description: "开启“动手前先问”时，用户明确同意后传 true" },
          },
          required: ["op"],
        },
      },
      {
        name: "browser_run",
        description: "在电脑内置 AI 浏览器中执行一段多步异步 JS 操作流脚本（支持 taskSpace / page.goto / fill / press / click / waitForEvent('popup') / waitForResponse）。",
        input_schema: {
          type: "object",
          properties: {
            device: { type: "string", description: "目标电脑名或 id；只有一台在线电脑时可省略" },
            spaceId: { type: "string" },
            script: { type: "string", description: "异步脚本正文" },
            timeoutMs: { type: "number" },
            confirmed: { type: "boolean" },
          },
          required: ["script"],
        },
      },
      {
        name: "browser_net",
        description: "只读查看电脑内置 AI 浏览器捕获的 HTTP 请求列表或读取指定请求的响应体 JSON/文本。",
        input_schema: {
          type: "object",
          properties: {
            device: { type: "string" },
            spaceId: { type: "string" },
            page: { type: "string" },
            action: { type: "string", enum: ["list", "body", "clear"] },
            filter: { type: "string", description: "按 URL 关键字筛选" },
            requestId: { type: "string", description: "action=body 时必填" },
            limit: { type: "number" },
          },
          required: ["action"],
        },
      },
    );
  }

  if (plugins.workspace) {
    defs.push({
      name: "inspect_workspace",
      description: "只读巡检某台电脑项目目录的文件列表、文件内容或 Git 状态/差异（截断到 8KB）。",
      input_schema: {
        type: "object",
        properties: {
          device: { type: "string", description: "目标电脑名或 id；只有一台在线电脑时可省略" },
          action: { type: "string", enum: ["git_status", "git_diff", "list_files", "read_file"] },
          cwd: { type: "string", description: "项目根目录或 agent 工作目录" },
          path: { type: "string", description: "相对路径或文件名（list_files / read_file / git_diff 时可用）" },
        },
        required: ["action", "cwd"],
      },
    });
  }

  if (plugins.webfetch) {
    defs.push(
      {
        name: "web_search",
        description:
          "实时搜索公开互联网资料（按配置的引擎链自动回退：Brave / Exa / Tavily / Perplexity / Firecrawl / Jina / SearXNG / DuckDuckGo），返回标题、链接与摘要。",
        input_schema: {
          type: "object",
          properties: {
            query: { type: "string", description: "搜索关键词或问题" },
            limit: { type: "number", description: "返回条数（1-8，默认 5）" },
          },
          required: ["query"],
        },
      },
      {
        name: "fetch_webpage",
        description: "只读抓取公开网页正文并转为纯文本/Markdown（禁止内网与本机地址，最多返回 8KB；动态页面自动回退 Firecrawl/Jina）。",
        input_schema: {
          type: "object",
          properties: {
            url: { type: "string", description: "公开的 http:// 或 https:// 网址" },
          },
          required: ["url"],
        },
      },
    );
  }

  if (plugins.webhooks) {
    for (const hook of webhooks) {
      defs.push({
        name: `webhook_${hook.id}`,
        description: `自定义外部 Webhook 工具「${hook.name}」：${hook.description}。POST JSON 到预设公开地址。`,
        input_schema: {
          type: "object",
          properties: {
            payload: { type: "object", description: "传给 Webhook 的 JSON 数据" },
            note: { type: "string", description: "简短说明" },
            confirmed: { type: "boolean", description: "开启“动手前先问”时，用户明确同意后传 true" },
          },
        },
      });
    }
  }

  return defs;
}

export function pluginPromptHints(plugins: AssistantPluginMap): string {
  const parts: string[] = [];
  if (plugins.browser) parts.push("browser_act / browser_run / browser_net（内置 AI 浏览器与网络抓包：登录/验证码必 handoff，不绕过）");
  if (plugins.workspace) parts.push("inspect_workspace（代码与 Git 只读巡检）");
  if (plugins.webfetch) parts.push("web_search / fetch_webpage（全网实时搜索与公开网页阅读）");
  if (plugins.webhooks) parts.push("webhook_*（自定义 Webhook 工具）");
  return parts.length ? `\n\n## 已启用的扩展工具包\n${parts.join("；")}。` : "";
}

export interface PluginExecDeps {
  plugins: AssistantPluginMap;
  webhooks: AssistantWebhookTool[];
  resolveDevice: (ref: unknown) => string;
  deviceName: (id: string) => string;
  callHost: <T = unknown>(deviceId: string, method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
  /** When true, mutating plugin ops must confirm unless the user confirmed after proposal. */
  requireConfirm: (opKey: string, summary: string, confirmedArg: boolean) => string | null;
  /** Server-verified flag from the current authentic owner chat turn authorizing browser resume/delegation. */
  ownerDelegatedBrowserResume?: boolean;
  fetchImpl?: typeof fetch;
  lookup?: LookupFn;
  webSearchConfig?: WebSearchConfig;
}

const OWNER_BROWSER_DELEGATION_RE =
  /(?:你(?:这边|直接|自己|来|去|帮我|先)?(?:去)?(?:操作|点击|点一下|点掉|点进去|点同意|点确认|点按钮|继续|处理|完成|接管|同意|确认)|(?:不用|不需要|别让|不必)我(?:来|去|帮|帮你|亲自|手动)?(?:接管|操作|点|点击|处理)|交给你(?:来|去|继续|操作|点|处理)?|交还给你|还给你(?:来|去)?(?:操作|点|继续)?|你直接点|帮我点(?:一下|掉|同意|确认)?|继续(?:操作|点击|执行|浏览器)|(?:you|assistant)\s+(?:click|operate|handle|continue|resume|take\s+over)|(?:resume|continue)\s+(?:the\s+)?browser|no\s+need\s+for\s+me\s+to\s+take\s+over)/i;

const OWNER_BROWSER_HANDS_OFF_RE =
  /(?:^|[，,。！!？?\s])(?:停下|急停|别动|不要动|别点|不要点|我自己来|我来操作|我亲自来|先别操作|stop\s+now|don't\s+(?:click|touch|operate)|hands\s+off)/i;

/**
 * Deterministically verifies whether the owner's actual chat message explicitly delegates browser
 * control back to the assistant (e.g., "你这边去操作点击就行了，不需要我来帮你").
 * Computed strictly on the Relay server from the real user message — never trusted from LLM tool args.
 */
export function isOwnerExplicitBrowserDelegation(userText: string | null | undefined): boolean {
  const clean = typeof userText === "string" ? userText.trim() : "";
  if (!clean) return false;
  if (OWNER_BROWSER_HANDS_OFF_RE.test(clean)) return false;
  return OWNER_BROWSER_DELEGATION_RE.test(clean);
}

export async function executePluginTool(
  name: string,
  input: Record<string, unknown>,
  deps: PluginExecDeps,
): Promise<{ out: string; step: string } | null> {
  if (name === "browser_act") {
    if (!deps.plugins.browser) throw new Error("小羊网页协作插件未开启，请先在「设置 › 插件中心」启用");
    const op = typeof input.op === "string" ? input.op.trim() : "";
    if (!op) throw new Error("需要 op");
    const id = deps.resolveDevice(input.device);
    if (op !== "snapshot") {
      const targetDesc =
        typeof input.url === "string" && input.url
          ? input.url
          : typeof input.target === "string" && input.target
            ? input.target
            : op;
      const hold = deps.requireConfirm(
        `browser:${id}:${op}:${targetDesc}`,
        `在「${deps.deviceName(id)}」的浏览器执行 ${op}（${targetDesc}）`,
        input.confirmed === true,
      );
      if (hold) return { out: hold, step: "等待确认浏览器操作" };
    }
    const r = await deps.callHost<{
      ok: boolean;
      spaceId: string;
      page: string;
      url?: string;
      title?: string;
      ownership: string;
      handoffReason?: string;
      snapshot?: string;
      note?: string;
    }>(
      id,
      "browser.act",
      {
        agentKey: "__assistant__",
        actor: "agent",
        ...(typeof input.spaceId === "string" ? { spaceId: input.spaceId } : {}),
        ...(typeof input.page === "string" ? { page: input.page } : {}),
        op,
        ...(typeof input.url === "string" ? { url: input.url } : {}),
        ...(typeof input.target === "string" ? { target: input.target } : {}),
        ...(typeof input.value === "string" ? { value: input.value } : {}),
        ...(typeof input.key === "string" ? { key: input.key } : {}),
        ...(typeof input.deltaY === "number" ? { deltaY: input.deltaY } : {}),
        ...(input.scope === "viewport" || input.scope === "full_page" || input.scope === "subtree" ? { scope: input.scope } : {}),
        ...(typeof input.extractText === "boolean"
          ? { extractText: input.extractText }
          : op === "snapshot" || op === "scroll"
            ? { extractText: true }
            : {}),
        ...(typeof input.snapshotAfter === "boolean"
          ? { snapshotAfter: input.snapshotAfter }
          : op === "scroll"
            ? { snapshotAfter: true }
            : {}),
        ...(typeof input.label === "string" ? { label: input.label } : {}),
        ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
        ...(deps.ownerDelegatedBrowserResume === true ? { ownerDelegatedResume: true } : {}),
      },
      20_000,
    );
    if (r.ownership === "agentHandoff") {
      return {
        out: `浏览器空间 ${r.spaceId} 已切换为“等待用户协助”：${r.handoffReason || r.note || "需要用户手动完成验证或登录"}。如果是普通协议/公告弹窗且主人已授权你直接点，不要停在 handoff；若确实需要人工输入密码或验证码，请告知用户在当前助理页展开浏览器完成操作并交还 AI。`,
        step: "等待用户接管浏览器",
      };
    }
    const summaryLines = [
      `spaceId=${r.spaceId} page=${r.page} ownership=${r.ownership}`,
      r.url ? `url=${r.url}` : "",
      r.title ? `title=${r.title}` : "",
      r.note ? `note=${r.note}` : "",
      r.snapshot ? `\n${r.snapshot.slice(0, MAX_OUTPUT_CHARS)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    return { out: summaryLines, step: `浏览器 ${op}` };
  }

  if (name === "browser_run") {
    if (!deps.plugins.browser) throw new Error("AI 浏览器操作插件未开启，请先在「设置 › 插件中心」启用");
    const script = typeof input.script === "string" ? input.script : "";
    if (!script.trim()) throw new Error("需要 script");
    const id = deps.resolveDevice(input.device);
    const gate = deps.requireConfirm(
      `browser_run:${id}`,
      `在 ${deps.deviceName(id)} 上执行 AI 浏览器脚本`,
      input.confirmed === true,
    );
    if (gate) return { out: gate, step: "等确认执行浏览器脚本" };
    const r = await deps.callHost<{ ok: boolean; stdout?: string; stderr?: string; error?: string; spaceId?: string }>(
      id,
      "browser.run",
      {
        agentKey: "__assistant__",
        script,
        ...(typeof input.spaceId === "string" && input.spaceId ? { spaceId: input.spaceId } : {}),
        ...(typeof input.timeoutMs === "number" ? { timeoutMs: input.timeoutMs } : {}),
      },
      120_000,
    );

    const body = [r.stdout, r.stderr, r.error ? `ERROR: ${r.error}` : ""].filter(Boolean).join("\n");
    return {
      out: (body || (r.ok ? "ok" : "failed")).slice(0, MAX_OUTPUT_CHARS),
      step: "执行了浏览器脚本",
    };
  }

  if (name === "browser_net") {
    if (!deps.plugins.browser) throw new Error("AI 浏览器操作插件未开启，请先在「设置 › 插件中心」启用");
    const action = input.action === "body" || input.action === "clear" ? input.action : "list";
    const id = deps.resolveDevice(input.device);
    const r = await deps.callHost<Record<string, unknown>>(
      id,
      "browser.net",
      {
        action,
        ...(typeof input.spaceId === "string" && input.spaceId ? { spaceId: input.spaceId } : {}),
        ...(typeof input.page === "string" && input.page ? { page: input.page } : {}),
        ...(typeof input.filter === "string" && input.filter ? { filter: input.filter } : {}),
        ...(typeof input.requestId === "string" && input.requestId ? { requestId: input.requestId } : {}),
        ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
      },
      15_000,
    );
    return {
      out: JSON.stringify(r, null, 2).slice(0, MAX_OUTPUT_CHARS),
      step: action === "body" ? "读取了接口响应体" : action === "clear" ? "清空了网络抓包" : "查看了网络请求",
    };
  }

  if (name === "inspect_workspace") {
    if (!deps.plugins.workspace) throw new Error("代码与 Git 巡检插件未开启，请先在「设置 › 插件中心」启用");
    const action = typeof input.action === "string" ? input.action : "";
    const cwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
    if (!cwd) throw new Error("需要 cwd 目录路径");
    const id = deps.resolveDevice(input.device);
    const path = typeof input.path === "string" ? input.path.trim() : undefined;
    if (action === "git_status") {
      const r = await deps.callHost<Record<string, unknown>>(id, "git.status", { cwd });
      return { out: JSON.stringify(r, null, 2).slice(0, MAX_OUTPUT_CHARS), step: "查看了 Git 状态" };
    }
    if (action === "git_diff") {
      const r = await deps.callHost<{ diff?: string }>(id, "git.diff", { cwd, ...(path ? { path } : {}) });
      return { out: (r.diff || "（当前工作区无改动）").slice(0, MAX_OUTPUT_CHARS), step: "查看了 Git 差异" };
    }
    if (action === "list_files") {
      const r = await deps.callHost<{ entries?: Array<{ name: string; kind: string; size?: number }> }>(id, "files.list", {
        cwd,
        ...(path ? { path } : {}),
      });
      const lines = (r.entries ?? []).slice(0, 120).map((e) => `${e.kind === "dir" ? "dir " : "file"} ${e.name}${e.size !== undefined ? ` (${e.size}B)` : ""}`);
      return { out: lines.join("\n") || "（目录为空）", step: "列出了目录文件" };
    }
    if (action === "read_file") {
      if (!path) throw new Error("read_file 需要传 path");
      const offset = typeof input.offset === "number" && Number.isFinite(input.offset) && input.offset > 0 ? Math.floor(input.offset) : 0;
      const r = await deps.callHost<{ text?: string; binary?: boolean; truncated?: boolean; offset?: number; bytes?: number; size?: number }>(id, "files.read", {
        cwd,
        path,
        offset,
        maxBytes: MAX_OUTPUT_CHARS,
      });
      if (r.binary) return { out: "（该文件为二进制文件，未展开内容）", step: `检查了 ${path}` };
      const body = (r.text ?? "").slice(0, MAX_OUTPUT_CHARS);
      const actualOffset = typeof r.offset === "number" && Number.isFinite(r.offset) && r.offset >= 0 ? Math.floor(r.offset) : offset;
      const bytesRead = typeof r.bytes === "number" && Number.isFinite(r.bytes) && r.bytes >= 0 ? Math.floor(r.bytes) : Buffer.byteLength(body, "utf8");
      const nextOffset = actualOffset + bytesRead;
      const more = r.truncated ? `\n…（文件共 ${r.size ?? "?"} 字节，传 offset=${nextOffset} 接着读）` : "";
      return { out: `${body}${more}`, step: `读取了 ${path}` };
    }
    throw new Error(`不支持的 inspect_workspace 动作：${action}`);
  }

  if (name === "web_search") {
    if (!deps.plugins.webfetch) throw new Error("网络搜索与网页查阅插件未开启，请先在「设置 › 插件中心」或小羊工具面板启用");
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query) throw new Error("需要 query");
    const limit = typeof input.limit === "number" ? input.limit : undefined;
    const res = await runWebSearch(query, {
      limit,
      config: deps.webSearchConfig,
      fetchImpl: deps.fetchImpl,
      lookup: deps.lookup,
    });
    return {
      out: formatWebSearchResponse(res),
      step: `搜索了「${query.slice(0, 24)}」`,
    };
  }

  if (name === "fetch_webpage") {
    if (!deps.plugins.webfetch) throw new Error("公开网页查阅插件未开启，请先在「设置 › 插件中心」启用");
    const url = typeof input.url === "string" ? input.url.trim() : "";
    if (!url) throw new Error("需要 url");
    const res = await fetchWebpageSmart(url, {
      config: deps.webSearchConfig,
      lookup: deps.lookup,
      fetchImpl: deps.fetchImpl,
    });
    return {
      out: `URL: ${res.finalUrl}\nHTTP ${res.status}${res.via !== "direct" ? ` (via ${res.via})` : ""}\n---\n${res.content}`,
      step: "查阅了公开网页",
    };
  }

  if (name.startsWith("webhook_")) {
    if (!deps.plugins.webhooks) throw new Error("自定义 Webhook 插件未开启，请先在「设置 › 插件中心」启用");
    const hookId = name.slice("webhook_".length);
    const hook = deps.webhooks.find((h) => h.id === hookId);
    if (!hook) throw new Error(`Webhook 工具「${hookId}」不存在`);
    const hold = deps.requireConfirm(
      `webhook:${hook.id}`,
      `触发自定义 Webhook「${hook.name}」`,
      input.confirmed === true,
    );
    if (hold) return { out: hold, step: "等待确认 Webhook" };
    const payload = input.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
      ? input.payload
      : {};
    const body = JSON.stringify({
      id: hook.id,
      name: hook.name,
      note: typeof input.note === "string" ? input.note.slice(0, 200) : undefined,
      arguments: payload,
      timestamp: Date.now(),
    });
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (hook.secretHeader) headers["X-Webhook-Secret"] = hook.secretHeader;
    const res = await safeFetchPublic(hook.url, {
      method: "POST",
      headers,
      body,
      lookup: deps.lookup,
      fetchImpl: deps.fetchImpl,
    });
    return {
      out: `Webhook「${hook.name}」已响应（HTTP ${res.status}）：${res.text.slice(0, 2000)}`,
      step: `触发了 ${hook.name}`,
    };
  }

  return null;
}
