import dns from "node:dns/promises";
import net from "node:net";
import {
  ACTION_CHAIN_ACTION_KINDS,
  ACTION_CHAIN_HANDOFF_SIGNAL,
  ACTION_CHAIN_TARGET_MODES,
  SDK_ASSISTANT_PLUGIN_IDS,
  validateAndNormalizeActionChainParams,
  type ActionChainRunParams,
  type ActionChainRunResult,
  type AssistantMediaAssetRecord,
  type AssistantPluginId,
  type AssistantWebhookTool,
  type CoreAssistantPluginId,
  type DecisionBackendConfig,
  type SdkAssistantPluginId,
} from "@herdr-pocket/protocol";
import type { ToolDef } from "./llm.ts";
import {
  getDefaultAssistantPluginRuntime, redactPluginSecrets, redactPluginSecretsDeep,
  type AssistantPluginRuntime,
} from "./pluginRuntime.ts";
import {
  TEA_SOCIAL_READ_ONLY_TOOLS,
  executeTeaSocialTool,
  getActiveTeaToolsRuntime,
  teaSocialPromptHint,
  teaSocialToolDefs,
  type TeaToolsRuntime,
} from "./teaTools.ts";
import {
  fetchWebpageSmart,
  formatWebSearchResponse,
  runWebSearch,
  type WebSearchConfig,
} from "./websearch.ts";

export type AssistantPluginMap = Record<CoreAssistantPluginId, boolean> &
  Partial<Record<SdkAssistantPluginId, boolean>>;

function buildAssistantPluginMap(
  core: Record<CoreAssistantPluginId, boolean>,
  sdkOverrides?: Partial<Record<string, unknown>>,
): AssistantPluginMap {
  const out: AssistantPluginMap = {
    herdr: core.herdr,
    uniflo: core.uniflo,
    browser: core.browser,
    workspace: core.workspace,
    webfetch: core.webfetch,
    webhooks: core.webhooks,
  };
  for (const id of SDK_ASSISTANT_PLUGIN_IDS) {
    if (sdkOverrides?.[id] === true) {
      out[id] = true;
    } else {
      Object.defineProperty(out, id, {
        value: false,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

export const DEFAULT_PLUGINS: AssistantPluginMap = buildAssistantPluginMap({
  herdr: true,
  uniflo: true,
  browser: false,
  workspace: false,
  webfetch: false,
  webhooks: false,
});

/** Tool names belonging to the `herdr` tool-pack plugin (mirrors `plugins/assistant/herdr/manifest.json`). */
export const HERDR_PLUGIN_TOOLS = new Set([
  "list_agents",
  "list_devices",
  "read_agent",
  "send_to_agent",
  "press_keys",
  "list_launchers",
  "list_agent_models",
  "set_agent_model",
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

export const PLUGIN_READ_ONLY_TOOLS = new Set([
  "inspect_workspace",
  "web_search",
  "fetch_webpage",
  "image_prompt_refine",
  "video_storyboard",
  "sticker_search_library",
  "tts_list_voices",
  "doc_outline_digest",
  "doc_action_items",
  "translate_prepare_brief",
  "translate_glossary_check",
  "rss_fetch_feed",
  "rss_digest_topics",
  "brief_compose_digest",
  ...TEA_SOCIAL_READ_ONLY_TOOLS,
]);

const MAX_WEBHOOKS = 16;
const MAX_OUTPUT_CHARS = 8000;
/** Default snapshot character budget kept below assistant tool_result clipping (6000) so @eN refs never get cut off. */
const DEFAULT_BROWSER_SNAPSHOT_MAX_CHARS = 5200;
const MIN_BROWSER_SNAPSHOT_MAX_CHARS = 200;
const MAX_BROWSER_SNAPSHOT_MAX_CHARS = 120_000;
/** Max base64 length accepted for multimodal tool screenshots (matches assistant vision budget). */
const MAX_PLUGIN_IMAGE_BASE64_CHARS = 1_500_000;
const BROWSER_ACT_DEFAULT_TIMEOUT_MS = 20_000;
const BROWSER_ACT_BATCH_TIMEOUT_MS = 60_000;
const BROWSER_ACT_WAIT_TIMEOUT_BUFFER_MS = 10_000;
const BROWSER_ACT_MAX_BATCH_ACTIONS = 32;
/** Numeric browser_act parameters that LLMs occasionally emit as numeric strings (e.g. `"1500"`). */
const NUMERIC_BROWSER_ACTION_FIELDS = [
  "holdMs",
  "durationMs",
  "ms",
  "timeoutMs",
  "x",
  "y",
  "toX",
  "toY",
  "steps",
  "deltaX",
  "deltaY",
  "repeat",
  "intervalMs",
  "quality",
  "maxChars",
  "limit",
] as const;

/** Coerces finite numbers or trimmed finite numeric strings; returns `undefined` for non-numeric/non-finite inputs. */
export function coerceFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Recursively normalizes numeric-string fields inside `browser_act(op='batch')` `actions[]` items. */
export function normalizeBrowserBatchActions(rawActions: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(rawActions)) return undefined;
  return rawActions.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return {};
    const src = item as Record<string, unknown>;
    const out: Record<string, unknown> = { ...src };
    for (const field of NUMERIC_BROWSER_ACTION_FIELDS) {
      if (field in out) {
        const coerced = coerceFiniteNumber(out[field]);
        if (coerced !== undefined) {
          out[field] = coerced;
        } else {
          delete out[field];
        }
      }
    }
    if (Array.isArray(out.keys)) {
      out.keys = out.keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0);
    }
    return out;
  });
}

function extractCandidateDeviceIdsFromError(message: string): string[] {
  const match = /要指定电脑[：:]\s*(.+)$/.exec(message);
  if (!match?.[1]) return [];
  const out: string[] = [];
  for (const part of match[1].split(/[、,]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    const id = (eqIdx > 0 ? trimmed.slice(0, eqIdx) : trimmed).trim();
    if (id) out.push(id);
  }
  return out;
}

function resolveBrowserDevice(
  rawDevice: unknown,
  explicitSpaceId: string | undefined,
  deps: PluginExecDeps,
): string {
  const hasExplicitDevice = typeof rawDevice === "string" && rawDevice.trim().length > 0;
  if (hasExplicitDevice) {
    return deps.resolveDevice(rawDevice);
  }
  try {
    return deps.resolveDevice(rawDevice);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const candidates = new Set<string>();
    if (Array.isArray(deps.onlineDevices)) {
      for (const dev of deps.onlineDevices) {
        if (dev?.id && dev.online !== false) candidates.add(dev.id);
      }
    }
    const pinnedDev = deps.getPinnedBrowserDevice?.();
    if (typeof pinnedDev === "string" && pinnedDev.trim()) {
      candidates.add(pinnedDev.trim());
    }
    for (const parsedId of extractCandidateDeviceIdsFromError(errMsg)) {
      candidates.add(parsedId);
    }

    const pinnedMatches: Array<{ id: string; spaceId: string }> = [];
    for (const candId of candidates) {
      if (deps.isDeviceOnline && !deps.isDeviceOnline(candId)) continue;
      const pinnedSpace = deps.getPinnedBrowserSpace?.(candId);
      if (typeof pinnedSpace === "string" && pinnedSpace.trim()) {
        pinnedMatches.push({ id: candId, spaceId: pinnedSpace.trim() });
      }
    }

    const exactSpaceMatches = explicitSpaceId
      ? pinnedMatches.filter((m) => m.spaceId === explicitSpaceId)
      : pinnedMatches;
    if (exactSpaceMatches.length === 1) {
      return deps.resolveDevice(exactSpaceMatches[0]!.id);
    }
    if (
      exactSpaceMatches.length === 0 &&
      typeof pinnedDev === "string" &&
      pinnedDev.trim() &&
      (!deps.isDeviceOnline || deps.isDeviceOnline(pinnedDev.trim()))
    ) {
      return deps.resolveDevice(pinnedDev.trim());
    }
    throw err;
  }
}
/** Read-only browser.act operations whose payload must never be swallowed during agentHandoff. */
const BROWSER_ACT_READ_ONLY_OPS = new Set([
  "spaces",
  "snapshot",
  "tabs",
  "screenshot",
  "visual_tags",
  "visual_diff",
  "describe",
  "timeline",
  "net_list",
  "net_body",
]);
/** Frictionless self-cleanup ops that never require interactive confirmation popups. */
const BROWSER_ACT_FRICTIONLESS_OPS = new Set(["spaces", "finish"]);
const PRIVATE_HOST_SUFFIXES = [".local", ".internal", ".localhost", ".arpa", ".home.arpa"];

export function normalizePlugins(raw: unknown): AssistantPluginMap {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return buildAssistantPluginMap(
    {
      herdr: obj.herdr !== false,
      uniflo: obj.uniflo !== false,
      browser: obj.browser === true,
      workspace: obj.workspace === true,
      webfetch: obj.webfetch === true,
      webhooks: obj.webhooks === true,
    },
    obj,
  );
}

export function serializePlugins(map: AssistantPluginMap): Partial<Record<AssistantPluginId, boolean>> {
  const out: Partial<Record<AssistantPluginId, boolean>> = {};
  if (!map.herdr) out.herdr = false;
  if (!map.uniflo) out.uniflo = false;
  for (const k of ["browser", "workspace", "webfetch", "webhooks"] as const) {
    if (map[k]) out[k] = true;
  }
  for (const k of SDK_ASSISTANT_PLUGIN_IDS) {
    if (map[k] === true) out[k] = true;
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

export function pluginToolDefs(
  plugins: AssistantPluginMap,
  webhooks: AssistantWebhookTool[],
  opts?: {
    actionChainEnabled?: boolean;
    teaToolsEnabled?: boolean;
    pluginRuntime?: AssistantPluginRuntime;
  },
): ToolDef[] {
  const defs: ToolDef[] = [];

  if (plugins.browser) {
    defs.push(
      {
        name: "browser_act",
        description:
          "操作已授权开启 AI 浏览器插件的电脑内置跨平台 Chromium 浏览器（与当前助理会话绑定，不干扰其他终端）。" +
          "默认采用高密度纯文本模式省 token：用 snapshot（优先返回交互 @eN 元素再附可读正文 [Readable Content]，支持 scope='viewport'|'full_page'|'subtree' 与 maxChars）直接读内容；click/fill/press/navigate/open/scroll/drag/resume/batch 均支持 snapshotAfter=true，一步完成动作并拿回最新页面内容。" +
          `多步连续操作/游戏连招/视角旋转+移动+等待务必优先用 op='batch'（传入 actions 数组一次执行 1..${BROWSER_ACT_MAX_BATCH_ACTIONS} 步，子步骤支持 repeat 与 intervalMs 连发，并可附 screenshotAfter=true 和/或 visualDiffAfter=true 在同一次 RPC 返回压缩截图与画面变化检测，避免 1 步 1 轮往返浪费）。` +
          "键盘长按（如游戏 WASD/Shift 移动）用 press(key/keys, holdMs) 自动聚焦 canvas/video 并以连续 autoRepeat 保持按键，或在 batch 中组合 key_down / wait(durationMs) / mouse_move / mouse_down / drag / mouse_up / key_up（中途报错或 handoff 自动释放所有按键/鼠标，绝不卡键）。" +
          "面对 <canvas>、WebGL 或纯图形按钮无法用 DOM 文本定位时，调用 op='visual_tags' 获取带 Set-of-Mark 编号与 0..1000 归一化坐标的标注图，再用 click/drag/mouse_move 配合 coordSpace='norm1000' 精准操作，并用 visualDiffAfter=true 或 op='visual_diff' 核验画面是否产生有效变化。" +
          "如果打开动态网页/信息流首次快照还在加载或只看到推荐栏，不要看一眼就撤，接着 wait(durationMs)、scroll 或再 snapshot 直到正文出现；用户让你「看遍/详细看整个网站」时，逐个点开所有主要窗口、标签和分区读完再总结。普通文字读取绝不用 screenshot 浪费 token。" +
          "可用 op：spaces（只读列出全部活跃空间）、open/navigate/back/forward/reload、snapshot/describe/timeline、click/dblclick/hover、fill/type/select/press/key_down/key_up/mouse_down/mouse_up/mouse_move/scroll/drag、wait/verify、batch、visual_tags/visual_diff、tabs、screenshot、handoff/resume/popout/finish（支持 disposition='destroy'|'save_and_close'|'keep_for_user' 与 saveState/keep）。" +
          "遇到真正的登录框、密码输入、短信/扫码认证、支付或验证码时才触发 handoff，严禁绕过；普通的用户协议/隐私条款/Cookie/公告弹窗（如「同意」「接受」「我知道了」「关闭」）不是敏感验证，可直接 click 处理，不要无故 handoff。" +
          "若空间正处于等待接管（agentHandoff），而你在本轮对话里明确让继续或告知已完成登录/验证（如“我帮你登录了”“好了”），请直接调用 resume 或对应操作继续完成。任务办完后主动调用 finish(disposition='destroy' 或 'save_and_close') 收干净，不要长期留置无用浮窗。",
        input_schema: {
          type: "object",
          properties: {
            device: { type: "string", description: "目标电脑名或 id；只有一台在线电脑或本会话已绑定浏览器空间时可省略" },
            spaceId: { type: "string", description: "浏览器空间 id；第一次 open 时自动创建" },
            page: { type: "string", description: "页签标识（如 p1）" },
            op: {
              type: "string",
              enum: [
                "spaces",
                "open",
                "navigate",
                "back",
                "forward",
                "reload",
                "snapshot",
                "describe",
                "timeline",
                "click",
                "dblclick",
                "hover",
                "fill",
                "type",
                "select",
                "press",
                "key_down",
                "key_up",
                "scroll",
                "drag",
                "mouse_down",
                "mouse_up",
                "mouse_move",
                "wait",
                "verify",
                "tabs",
                "screenshot",
                "batch",
                "visual_tags",
                "visual_diff",
                "handoff",
                "resume",
                "popout",
                "finish",
              ],
            },
            url: { type: "string" },
            target: { type: "string", description: "snapshot 返回的 @eN 引用、text=... 或 CSS 选择器" },
            value: { type: "string" },
            key: { type: "string", description: "单个按键名（如 'w'、'Space'、'Shift'、'Escape'、'Enter'、'ControlOrMeta+a'）" },
            keys: {
              type: "array",
              items: { type: "string" },
              description: "op='press' 时同时按住的组合键数组（如 ['Shift','w'] 冲刺），配合 holdMs 使用（自动持续 autoRepeat 并聚焦 canvas）",
            },
            holdMs: {
              type: "number",
              description: "op='press' 或 'click' 长按毫秒数（0..15000，期间自动连续触发 autoRepeat 并在结束后自动松开，适合游戏移动/蓄力/长按确认）",
            },
            button: {
              type: "string",
              enum: ["left", "right", "middle"],
              description: "鼠标按键（click/dblclick/drag/mouse_down/mouse_up，默认 left，右键视角/菜单传 right）",
            },
            coordSpace: {
              type: "string",
              enum: ["css", "norm1000"],
              description: "坐标体系：'css'（默认视口像素）或 'norm1000'（0..1000 归一化比例坐标；看截图或 visual_tags 估算画面位置时务必传 'norm1000'，避免点出视口外）",
            },
            x: { type: "number", description: "X 坐标（按 coordSpace 解释：css 像素或 norm1000 的 0..1000 比例）" },
            y: { type: "number", description: "Y 坐标（按 coordSpace 解释：css 像素或 norm1000 的 0..1000 比例）" },
            toX: { type: "number", description: "drag 终点 X 坐标（按 coordSpace 解释）" },
            toY: { type: "number", description: "drag 终点 Y 坐标（按 coordSpace 解释）" },
            steps: { type: "number", description: "drag 插值步数（2..60，平滑转视角/滑动传 16..30）" },
            durationMs: { type: "number", description: "op='wait' 等待毫秒数（如 300/1000）或 op='drag' 持续毫秒数（0..10000，平滑转视角/滑块传 300..1200）" },
            deltaX: { type: "number" },
            deltaY: { type: "number" },
            waitKind: { type: "string", enum: ["load", "selector", "url", "timeout", "response", "function", "human"] },
            loadState: { type: "string", enum: ["domcontentloaded", "load", "networkidle"] },
            timeoutMs: { type: "number" },
            expect: {
              type: "object",
              description: "op='verify' 断言条件：{ urlIncludes?, titleIncludes?, selector?, textIncludes?, notTextIncludes?, responseUrl?, status? }",
            },
            actions: {
              type: "array",
              description: `op='batch' 顺序执行的 1..${BROWSER_ACT_MAX_BATCH_ACTIONS} 个子动作数组，支持 click/dblclick/hover/fill/type/select/press(holdMs,keys)/key_down/key_up/mouse_down/mouse_up/mouse_move/drag(steps,durationMs,coordSpace)/scroll/wait(durationMs)/navigate/back/forward/reload/verify/visual_tags/visual_diff/snapshot/screenshot，每项可选 repeat(1..16) 与 intervalMs(毫秒)`,
              items: {
                type: "object",
                properties: {
                  op: { type: "string" },
                  target: { type: "string" },
                  url: { type: "string" },
                  value: { type: "string" },
                  key: { type: "string" },
                  keys: { type: "array", items: { type: "string" } },
                  holdMs: { type: "number" },
                  button: { type: "string", enum: ["left", "right", "middle"] },
                  coordSpace: { type: "string", enum: ["css", "norm1000"] },
                  x: { type: "number" },
                  y: { type: "number" },
                  toX: { type: "number" },
                  toY: { type: "number" },
                  steps: { type: "number" },
                  durationMs: { type: "number" },
                  deltaX: { type: "number" },
                  deltaY: { type: "number" },
                  waitKind: { type: "string", enum: ["load", "selector", "url", "timeout", "response", "function", "human"] },
                  timeoutMs: { type: "number" },
                  expect: { type: "object" },
                  repeat: { type: "number", description: "重复执行该子动作的次数（1..16）" },
                  intervalMs: { type: "number", description: "重复执行该子动作之间的间隔毫秒数" },
                  label: { type: "string" },
                },
                required: ["op"],
              },
            },
            stopOnError: { type: "boolean", description: "op='batch' 遇错即停（默认 true；遇错自动释放所有按住的按键与鼠标）" },
            outline: { type: "boolean", description: "op='visual_tags' 是否在目标外围 2px 绘制 1px 轮廓框（默认 true）" },
            baselineDigest: { type: "string", description: "op='visual_diff' 或 visualDiffAfter=true 可选对比基线 SHA-256 摘要" },
            scope: { type: "string", enum: ["viewport", "full_page", "subtree"], description: "snapshot 抓取范围，读长文/信息流可传 full_page" },
            root: { type: "string", description: "scope='subtree' 时的根选择器或 @eN" },
            detail: { type: "string", enum: ["compact", "locator"] },
            diff: { type: "boolean", description: "snapshot 增量 diff 模式" },
            maxChars: { type: "number", description: "snapshot 最大字符预算（默认 5200，保证 @eN 引用不被截断）" },
            extractText: { type: "boolean", description: "是否在 snapshot 中优先提取可读正文（默认 true）" },
            snapshotAfter: { type: "boolean", description: "动作或 batch 结束后顺带返回一次新 snapshot，减少来回轮次" },
            screenshotAfter: { type: "boolean", description: "动作或 batch 结束后在同一次 RPC 顺带返回一张压缩 JPEG 截图（适合游戏/canvas 动作链一步观察结果）" },
            visualDiffAfter: { type: "boolean", description: "动作或 batch 结束后在同一次 RPC 顺带计算画面 visualDiff（验证按键/点击/拖拽是否产生可见变化）" },
            tabAction: { type: "string", enum: ["list", "open", "switch", "close"] },
            format: { type: "string", enum: ["png", "jpeg"] },
            quality: { type: "number" },
            fullPage: { type: "boolean" },
            label: { type: "string", description: "显示在虚拟光标旁的简短动作提示" },
            reason: { type: "string", description: "handoff 时说明需要协助的原因" },
            profileMode: { type: "string", enum: ["persistent", "ephemeral"], description: "open 空间隔离模式：一次性公开信息查询优先 ephemeral，需保留登录态用 persistent" },
            profileId: { type: "string", description: "可选持久工作 Profile 标识" },
            keep: { type: "array", items: { type: "string" }, description: "op='finish' 时仅保留给用户的页签标识列表（如 ['p1']）；传空或不传则清理 AI 页签" },
            saveState: { type: "boolean", description: "op='finish' 时保存持久 Profile 状态（Cookie/Storage）后再关闭销毁 AI 页签" },
            disposition: {
              type: "string",
              enum: ["destroy", "save_and_close", "keep_for_user"],
              description: "op='finish' 处置方式：destroy=彻底销毁、save_and_close=存状态后关闭、keep_for_user=留给用户继续查看",
            },
            confirmed: { type: "boolean", description: "开启“动手前先问”时，用户明确同意后传 true" },
          },
          required: ["op"],
        },
      },
      {
        name: "browser_run",
        description:
          "在电脑内置 AI 浏览器中执行一段多步异步 JS 操作流脚本。用法：taskSpace 是异步函数（不是对象，严禁调用 taskSpace.pages()），先 const sp = await taskSpace(spaceId); 或直接使用已绑定的 page（支持 page.goto / fill / press / click / waitForEvent('popup') / waitForResponse）。",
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
        description: "查看电脑内置 AI 浏览器捕获的 HTTP 请求列表、读取指定响应体，或清空抓包记录（clear 属于变更操作）。",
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
            confirmed: { type: "boolean", description: "开启“动手前先问”时，action=clear 需用户明确同意后传 true" },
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

  if (opts?.actionChainEnabled === true) {
    defs.push({
      name: "run_action_chain",
      description:
        "调用实验性「行动链快决策插件」在已连接电脑上以极低延迟闭环执行多步原生桌面（或可选浏览器）操作。" +
        "只需传入 2 个核心参数：`goal`（目标字符串或含 objective / doneCriteria / antiCriteria / verifyExpect / textSlots / safetyPolicy 的结构化目标）与 `actions`（由你按当前任务动态编排的声明式动作词表，支持 desktop_click / desktop_type / desktop_hotkey / desktop_scroll / desktop_drag / desktop_focus_app / desktop_zoom_region / desktop_wait_stable / batch 等原语及原子 microBatch；省略时自动使用内置桌面动作集）。" +
        "插件内置 4 级桌面定位（AX 剪枝 Top-23 → Auto-SoM → 像素定位 → 粗网格吸附）、双相帧差早退、Mouse Wins 人工优先及高风险安全拦截；遇到密码框/支付/删除会直接返回 [HANDOFF_RECOMMENDED] 转交人工，绝不越权点击。",
      input_schema: {
        type: "object",
        properties: {
          goal: {
            description:
              "任务目标：可传简短目标字符串，或结构化对象 { objective, doneCriteria?, antiCriteria?, verifyExpect?, textSlots?, maxSteps?, maxWallMs?, safetyPolicy? }。",
          },
          actions: {
            type: "array",
            description:
              "调用方动态编排的声明式动作链词表（ActionChainActionDef[]，省略时使用内置原生桌面动作集）。",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "唯一动作 ID（如 click_export / fill_and_submit）" },
                kind: { type: "string", enum: [...ACTION_CHAIN_ACTION_KINDS] },
                label: { type: "string", description: "供决策模型理解的动作短标签" },
                description: { type: "string", description: "可选详细说明" },
                targetMode: { type: "string", enum: [...ACTION_CHAIN_TARGET_MODES] },
                slotKey: { type: "string", description: "关联 goal.textSlots 中的填表槽位键名" },
                key: { type: "string", description: "按键名（如 Return / Tab / s / c / v）" },
                modifiers: { type: "array", items: { type: "string" }, description: "修饰键（Meta / Control / Alt / Shift）" },
                text: { type: "string", description: "固定输入文本（含中文自动走透明无损剪贴板事务）" },
                appName: { type: "string", description: "目标应用名称" },
                scrollDelta: { type: "object", properties: { dx: { type: "number" }, dy: { type: "number" } } },
                dragDelta: { type: "object", properties: { dx: { type: "number" }, dy: { type: "number" } } },
                waitMs: { type: "number" },
                microBatch: {
                  type: "array",
                  description: "原子微批子步骤数组（1..8 步，一次闭环执行完并帧差早退）",
                  items: { type: "object" },
                },
                risky: { type: "boolean", description: "高风险动作标记（触发人工确认移交）" },
              },
              required: ["id", "kind", "label"],
            },
          },
          target: {
            type: "object",
            description: "可选目标表面（默认 mode='desktop'；可指定 appName / windowId）。",
            properties: {
              mode: { type: "string", enum: ["desktop", "browser"] },
              appName: { type: "string" },
              windowId: { type: "string" },
            },
          },
          device: { type: "string", description: "目标电脑名或 id；只有一台在线电脑时可省略" },
          confirmed: { type: "boolean", description: "开启“动手前先问”时，用户明确同意后传 true" },
        },
        required: ["goal"],
      },
    });
  }

  const activeTeaRuntime =
    opts?.teaToolsEnabled === false
      ? null
      : opts?.teaToolsEnabled === true
        ? true
        : Boolean(getActiveTeaToolsRuntime());
  if (activeTeaRuntime) {
    defs.push(...teaSocialToolDefs());
  }

  const hasAnySdkEnabled = SDK_ASSISTANT_PLUGIN_IDS.some((id) => plugins[id] === true);
  if (hasAnySdkEnabled) {
    const rt = opts?.pluginRuntime ?? getDefaultAssistantPluginRuntime();
    defs.push(...rt.toolDefs(plugins));
  }

  return defs;
}

export function pluginPromptHints(
  plugins: AssistantPluginMap,
  opts?: {
    actionChainEnabled?: boolean;
    teaToolsEnabled?: boolean;
    pluginRuntime?: AssistantPluginRuntime;
  },
): string {
  const parts: string[] = [];
  if (plugins.browser) {
    parts.push("browser_act / browser_run / browser_net（内置 AI 浏览器与网络抓包；登录/验证码必 handoff，不绕过）");
  }
  if (plugins.workspace) parts.push("inspect_workspace（代码与 Git 只读巡检）");
  if (plugins.webfetch) parts.push("web_search / fetch_webpage（全网实时搜索与公开网页阅读）");
  if (plugins.webhooks) parts.push("webhook_*（自定义 Webhook 工具）");
  if (opts?.actionChainEnabled) {
    parts.push("run_action_chain（实验性行动链快决策插件：两参数 goal + actions 快速执行多步原生桌面任务，遇高风险/密码/人工接管立即返回 [HANDOFF_RECOMMENDED]）");
  }
  const hasTeaCircle =
    opts?.teaToolsEnabled === false
      ? false
      : opts?.teaToolsEnabled === true || Boolean(getActiveTeaToolsRuntime());
  if (hasTeaCircle) {
    parts.push(teaSocialPromptHint());
  }
  const hasAnySdkEnabled = SDK_ASSISTANT_PLUGIN_IDS.some((id) => plugins[id] === true);
  if (hasAnySdkEnabled) {
    const rt = opts?.pluginRuntime ?? getDefaultAssistantPluginRuntime();
    parts.push(...rt.promptHints(plugins));
  }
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
  /** Correlated Relay telemetry trace ID forwarded to Hostd for end-to-end log tracing. */
  traceId?: string;
  /** Correlated long-horizon goal ID forwarded to Hostd for end-to-end log tracing. */
  goalId?: string;
  /** True when executing inside a detached background task (calendar trigger, background goal, or wake). */
  isBackgroundTask?: boolean;
  /** True for autonomous scheduled/woken turns that must explicitly call op='open' before acting on any browser space. */
  requiresIsolatedBrowserOpen?: boolean;
  /** Returns the browser spaceId already bound to this specific execution turn on `deviceId`. */
  getPinnedBrowserSpace?: (deviceId: string) => string | undefined;
  /** Clears the current session's pinned browser space after `op="finish"` destroys it. */
  clearPinnedBrowserSpace?: (deviceId: string, spaceId?: string) => void;
  /** Optional helper returning the pinned browser host deviceId for the current conversation turn. */
  getPinnedBrowserDevice?: () => string | undefined;
  /** Optional predicate verifying whether a candidate pinned host is currently online. */
  isDeviceOnline?: (deviceId: string) => boolean;
  /** Optional snapshot of online hosts used for follow-up device auto-pinning when `device` is omitted. */
  onlineDevices?: ReadonlyArray<{ id: string; online?: boolean }>;
  /** Pins `spaceId` to this specific execution turn on `deviceId` so concurrent tasks never hijack each other's space. */
  setPinnedBrowserSpace?: (
    deviceId: string,
    spaceId: string,
    meta?: { createdByBackground?: boolean; ownership?: string },
  ) => void;
  fetchImpl?: typeof fetch;
  lookup?: LookupFn;
  webSearchConfig?: WebSearchConfig;
  actionChainEnabled?: boolean;
  actionChainBackend?: DecisionBackendConfig | null;
  actionChainApiKey?: string;
  /** Optional per-turn abort signal for immediate mid-turn cancellation/steer. */
  signal?: AbortSignal;
  /** Best-effort fire-and-forget cancellation hook for an in-flight host actionChain.run RPC. */
  cancelActionChain?: (deviceId: string, runId?: string) => void;
  imageLease?: import("./imageChat.ts").ImageLease;
  teaTools?: TeaToolsRuntime | null;
  pluginRuntime?: AssistantPluginRuntime;
}

const OWNER_BROWSER_DELEGATION_RE =
  /(?:你(?:这边|直接|自己|来|去|帮我|先|接着|继续)?(?:去)?(?:操作|点击|点一下|点掉|点进去|点同意|点确认|点按钮|继续|处理|完成|接管|同意|确认|肝)|帮我(?:长程)?(?:去)?肝|长程(?:去)?(?:肝|刷|执行|操作|跑)|接着(?:肝|操作|点)|把浏览器(?:控制权)?(?:交还|交)?给你|(?:不用|不需要|别让|不必)我(?:来|去|帮|帮你|亲自|手动)?(?:接管|操作|点|点击|处理|肝)|交给你(?:来|去|继续|操作|点|处理|肝)?|交还给你|还给你(?:来|去)?(?:操作|点|继续|肝)?|你直接点|帮我点(?:一下|掉|同意|确认)?|继续(?:操作|点击|执行|浏览器|肝)|(?:you|assistant)\s+(?:click|operate|handle|continue|resume|take\s+over)|(?:resume|continue)\s+(?:the\s+)?browser|no\s+need\s+for\s+me\s+to\s+take\s+over)/i;

const OWNER_BROWSER_HANDS_OFF_RE =
  /(?:^|[，,。！!？?\s])(?:停下|急停|别动|不要动|别点|不要点|我自己来|我来操作|我亲自来|先别操作|stop\s+now|don't\s+(?:click|touch|operate)|hands\s+off)/i;

const OWNER_POST_HANDOFF_NEGATION_RE =
  /(?:还没|没有(?:登录|登好|完成|搞定|验证|进去|扫码|授权)|没(?:登录|登好|登进去|好|搞定|完成|过|进去|登上)|登录失败|验证失败|失败了|进不去|登不上|卡住了|别继续|不要继续|先别|暂停|先等等|等等|取消|not\s+(?:done|logged|signed|ready|finished|verified)|haven't\s+(?:logged|signed|finished|verified)|didn't\s+work|can't\s+log\s*in|\bfailed\b|\bcancel\b|\bhold\s+on\b|\bwait\b)/i;

const OWNER_POST_HANDOFF_COMPLETION_RE =
  /(?:(?:我)?(?:已经|已|刚|刚刚)?(?:帮你|替你|给你)?(?:登录|登入|登|扫码|验证|授权|填|输入|点同意|点确认)(?:好了|完了|进去了|上了|过了|成功了|完成了|了)|验证码(?:填好了|输好了|过了|好了|完成了)|(?:已经|已)(?:登录|登入|进去|完成|验证|授权|扫码)|(?:^|[，,。！!？?\s])(?:好了|搞定了|弄好了|完成了|进去了|可以了|行了|继续吧|你继续|可以继续了|交给你了|logged\s+in|signed\s+in|i\s+(?:logged|signed)\s+in|all\s+set|captcha\s+done|verified|done|finished|completed|ready|go\s+ahead)(?:$|[，,。！!？?\s~～]))/i;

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

/**
 * Verifies whether the owner's reply immediately following an assistant handoff naturally signals
 * completion (e.g., "我帮你登录了", "登录好了", "登进去了", "验证码填好了", "好了", "logged in", "done"),
 * while strictly rejecting stop, hands-off, and negation phrases.
 */
export function isOwnerPostHandoffCompletion(userText: string | null | undefined): boolean {
  const clean = typeof userText === "string" ? userText.trim() : "";
  if (!clean) return false;
  if (OWNER_BROWSER_HANDS_OFF_RE.test(clean)) return false;
  if (OWNER_POST_HANDOFF_NEGATION_RE.test(clean)) return false;
  return OWNER_POST_HANDOFF_COMPLETION_RE.test(clean);
}

export interface PluginToolImage {
  mime: string;
  data: string;
}

export interface PluginToolResult {
  out: string;
  step: string;
  images?: PluginToolImage[];
  media?: AssistantMediaAssetRecord[];
}

export async function executePluginTool(
  name: string,
  input: Record<string, unknown>,
  deps: PluginExecDeps,
): Promise<PluginToolResult | null> {
  if (name === "browser_act") {
    if (!deps.plugins.browser) throw new Error("小羊网页协作插件未开启，请先在「设置 › 插件中心」启用");
    const op = typeof input.op === "string" ? input.op.trim() : "";
    if (!op) throw new Error("需要 op");
    if (op === "takeover") {
      return {
        out: "错误：takeover 是用户手动接管操作，会把浏览器控制权锁给人类并冻结 AI。AI 要恢复操作请调用 op='resume'；遇到真实登录/验证码需要人类协助时才调用 op='handoff'。",
        step: "拦截误用 takeover",
      };
    }
    const explicitSpaceId =
      typeof input.spaceId === "string" && input.spaceId.trim() ? input.spaceId.trim() : undefined;
    const id = resolveBrowserDevice(input.device, explicitSpaceId, deps);
    const isReadOnlyBrowserOp =
      BROWSER_ACT_READ_ONLY_OPS.has(op) &&
      !(op === "tabs" && typeof input.tabAction === "string" && input.tabAction !== "list");
    const isFrictionlessBrowserOp = isReadOnlyBrowserOp || BROWSER_ACT_FRICTIONLESS_OPS.has(op);
    if (!isFrictionlessBrowserOp) {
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

    const pinnedSpaceId = explicitSpaceId ? undefined : deps.getPinnedBrowserSpace?.(id);
    const effectiveSpaceId = op === "spaces" ? undefined : (explicitSpaceId ?? pinnedSpaceId);
    const allocateIsolatedBgSpace = Boolean(deps.isBackgroundTask && !effectiveSpaceId && op === "open");
    if (deps.requiresIsolatedBrowserOpen && !effectiveSpaceId && op !== "open" && op !== "spaces") {
      return {
        out: "当前是后台独立任务，尚未打开专属浏览器空间；请先调用 browser_act(op='open', url='...') 打开目标网页，不要直接操作前台正在使用的浏览器空间。",
        step: "隔离后台浏览器空间",
      };
    }

    const coercedHoldMs = coerceFiniteNumber(input.holdMs);
    const coercedDurationMs = coerceFiniteNumber(input.durationMs);
    const coercedMs = coerceFiniteNumber(input.ms);
    const coercedTimeoutMs = coerceFiniteNumber(input.timeoutMs);
    const coercedX = coerceFiniteNumber(input.x);
    const coercedY = coerceFiniteNumber(input.y);
    const coercedToX = coerceFiniteNumber(input.toX);
    const coercedToY = coerceFiniteNumber(input.toY);
    const coercedSteps = coerceFiniteNumber(input.steps);
    const coercedDeltaX = coerceFiniteNumber(input.deltaX);
    const coercedDeltaY = coerceFiniteNumber(input.deltaY);
    const coercedQuality = coerceFiniteNumber(input.quality);
    const coercedMaxChars = coerceFiniteNumber(input.maxChars);
    const coercedLimit = coerceFiniteNumber(input.limit);
    const normalizedActions = normalizeBrowserBatchActions(input.actions);

    const wantsSnapshot = op === "snapshot" || input.snapshotAfter === true || op === "scroll" || op === "batch";
    const resolvedMaxChars =
      coercedMaxChars !== undefined
        ? Math.max(MIN_BROWSER_SNAPSHOT_MAX_CHARS, Math.min(MAX_BROWSER_SNAPSHOT_MAX_CHARS, Math.floor(coercedMaxChars)))
        : wantsSnapshot
          ? DEFAULT_BROWSER_SNAPSHOT_MAX_CHARS
          : undefined;
    const effectiveWaitMs = coercedDurationMs ?? coercedMs ?? coercedTimeoutMs;
    const callTimeoutMs =
      op === "batch"
        ? Math.max(BROWSER_ACT_BATCH_TIMEOUT_MS, (coercedTimeoutMs ?? 0) + BROWSER_ACT_WAIT_TIMEOUT_BUFFER_MS)
        : op === "wait" && effectiveWaitMs !== undefined
          ? Math.max(BROWSER_ACT_DEFAULT_TIMEOUT_MS, Math.round(effectiveWaitMs) + BROWSER_ACT_WAIT_TIMEOUT_BUFFER_MS)
          : coercedHoldMs !== undefined && coercedHoldMs > 0
            ? Math.max(BROWSER_ACT_DEFAULT_TIMEOUT_MS, Math.round(coercedHoldMs) + BROWSER_ACT_WAIT_TIMEOUT_BUFFER_MS)
            : BROWSER_ACT_DEFAULT_TIMEOUT_MS;

    const r = await deps.callHost<{
      ok: boolean;
      spaceId: string;
      page: string;
      url?: string;
      title?: string;
      ownership: string;
      code?: string;
      handoffReason?: string;
      snapshot?: string;
      screenshotBase64?: string;
      visualTags?: Array<{ id: number; x: number; y: number; width: number; height: number; cx: number; cy: number }>;
      visualDiff?: {
        changed: boolean;
        relevant: boolean;
        bodyChanged: boolean;
        targetChanged: boolean;
        changedRatio: number;
        digest: string;
        baselineDigest?: string;
      };
      batchResults?: Array<{ index: number; op: string; ok: boolean; code?: string; note?: string; url?: string }>;
      verified?: { satisfied: boolean; reason: string; actual?: Record<string, unknown> };
      viewport?: { width: number; height: number };
      resolvedPoint?: { x: number; y: number; coordSpace: "css" | "norm1000"; outOfBounds?: boolean };
      tabs?: Array<{ label: string; title: string; url: string; active: boolean }>;
      spaces?: Array<{
        spaceId: string;
        name: string;
        domain: string;
        url: string;
        title: string;
        ownership: string;
        profileMode: string;
        profileId: string;
        authState?: string;
        pageCount: number;
        idleMs: number;
        createdAt: number;
      }>;
      savedState?: {
        domain: string;
        url: string;
        title: string;
        profileId: string;
        cookiesPersisted: boolean;
        savedAt: number;
      };
      spaceDestroyed?: boolean;
      timeline?: unknown[];
      requests?: unknown[];
      networkBody?: unknown;
      value?: unknown;
      note?: string;
    }>(
      id,
      "browser.act",
      {
        agentKey: "__assistant__",
        actor: "agent",
        ...(effectiveSpaceId ? { spaceId: effectiveSpaceId } : {}),
        ...(allocateIsolatedBgSpace
          ? { explicitCreate: true, background: true }
          : deps.isBackgroundTask && effectiveSpaceId
            ? { background: true }
            : {}),
        ...(typeof input.page === "string" ? { page: input.page } : {}),
        op,
        ...(typeof input.url === "string" ? { url: input.url } : {}),
        ...(typeof input.target === "string" ? { target: input.target } : {}),
        ...(typeof input.value === "string" ? { value: input.value } : {}),
        ...(typeof input.key === "string" ? { key: input.key } : {}),
        ...(Array.isArray(input.keys) ? { keys: input.keys.filter((k): k is string => typeof k === "string") } : {}),
        ...(coercedHoldMs !== undefined ? { holdMs: coercedHoldMs } : {}),
        ...(input.button === "left" || input.button === "right" || input.button === "middle" ? { button: input.button } : {}),
        ...(input.coordSpace === "css" || input.coordSpace === "norm1000" ? { coordSpace: input.coordSpace } : {}),
        ...(coercedX !== undefined ? { x: coercedX } : {}),
        ...(coercedY !== undefined ? { y: coercedY } : {}),
        ...(coercedToX !== undefined ? { toX: coercedToX } : {}),
        ...(coercedToY !== undefined ? { toY: coercedToY } : {}),
        ...(coercedSteps !== undefined ? { steps: coercedSteps } : {}),
        ...(coercedDurationMs !== undefined ? { durationMs: coercedDurationMs } : {}),
        ...(coercedMs !== undefined ? { ms: coercedMs } : {}),
        ...(typeof deps.traceId === "string" && deps.traceId ? { traceId: deps.traceId } : {}),
        ...(typeof deps.goalId === "string" && deps.goalId ? { goalId: deps.goalId } : {}),
        ...(coercedDeltaX !== undefined ? { deltaX: coercedDeltaX } : {}),
        ...(coercedDeltaY !== undefined ? { deltaY: coercedDeltaY } : {}),
        ...(typeof input.waitKind === "string" ? { waitKind: input.waitKind } : {}),
        ...(typeof input.loadState === "string" ? { loadState: input.loadState } : {}),
        ...(coercedTimeoutMs !== undefined ? { timeoutMs: coercedTimeoutMs } : {}),
        ...(coercedLimit !== undefined ? { limit: coercedLimit } : {}),
        ...(input.expect && typeof input.expect === "object" && !Array.isArray(input.expect) ? { expect: input.expect } : {}),
        ...(normalizedActions ? { actions: normalizedActions } : {}),
        ...(typeof input.stopOnError === "boolean" ? { stopOnError: input.stopOnError } : {}),
        ...(typeof input.outline === "boolean" ? { outline: input.outline } : {}),
        ...(typeof input.baselineDigest === "string" ? { baselineDigest: input.baselineDigest } : {}),
        ...(input.scope === "viewport" || input.scope === "full_page" || input.scope === "subtree" ? { scope: input.scope } : {}),
        ...(typeof input.root === "string" ? { root: input.root } : {}),
        ...(input.detail === "compact" || input.detail === "locator" ? { detail: input.detail } : {}),
        ...(typeof input.diff === "boolean" ? { diff: input.diff } : {}),
        ...(resolvedMaxChars !== undefined ? { maxChars: resolvedMaxChars } : {}),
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
        ...(typeof input.screenshotAfter === "boolean" ? { screenshotAfter: input.screenshotAfter } : {}),
        ...(typeof input.visualDiffAfter === "boolean" ? { visualDiffAfter: input.visualDiffAfter } : {}),
        ...(typeof input.tabAction === "string" ? { tabAction: input.tabAction } : {}),
        ...(input.format === "png" || input.format === "jpeg" ? { format: input.format } : {}),
        ...(coercedQuality !== undefined ? { quality: coercedQuality } : {}),
        ...(typeof input.fullPage === "boolean" ? { fullPage: input.fullPage } : {}),
        ...(typeof input.label === "string" ? { label: input.label } : {}),
        ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
        ...(input.profileMode === "persistent" || input.profileMode === "ephemeral"
          ? { profileMode: input.profileMode }
          : {}),
        ...(typeof input.profileId === "string" && input.profileId.trim() ? { profileId: input.profileId.trim() } : {}),
        ...(Array.isArray(input.keep)
          ? { keep: input.keep.filter((k): k is string => typeof k === "string" && k.trim().length > 0) }
          : {}),
        ...(typeof input.saveState === "boolean" ? { saveState: input.saveState } : {}),
        ...(input.disposition === "destroy" || input.disposition === "save_and_close" || input.disposition === "keep_for_user"
          ? { disposition: input.disposition }
          : {}),
        ...(deps.ownerDelegatedBrowserResume === true ? { ownerDelegatedResume: true } : {}),
      },
      callTimeoutMs,
    );

    // Any successful `op === "finish"` ends the agent's lease on that space (either destroying it or
    // transferring ownership to the user on `keep_for_user`), so ALWAYS clear the session pin to prevent
    // subsequent implicit `open` calls from colliding with a user-owned space (`TAKEN_OVER`).
    if (op === "finish" && r.ok) {
      deps.clearPinnedBrowserSpace?.(id, typeof r.spaceId === "string" ? r.spaceId.trim() : effectiveSpaceId);
    } else if (op !== "spaces" && typeof r.spaceId === "string" && r.spaceId.trim() && r.spaceId.trim() !== "none") {
      deps.setPinnedBrowserSpace?.(id, r.spaceId.trim(), {
        createdByBackground: allocateIsolatedBgSpace,
        ownership: r.ownership,
      });
    }

    if (r.ownership === "agentHandoff" && !isReadOnlyBrowserOp) {
      return {
        out: `浏览器空间 ${r.spaceId} 已切换为“等待用户协助”：${r.handoffReason || r.note || "需要用户手动完成验证或登录"}。如果是普通协议/公告弹窗且用户已授权直接点，不要停在 handoff；若确实需要人工输入密码或验证码，请告知用户在当前助理页展开浏览器完成操作并交还 AI。`,
        step: "等待用户接管浏览器",
      };
    }

    const images: PluginToolImage[] = [];
    let imageDroppedNote = "";
    if (typeof r.screenshotBase64 === "string" && r.screenshotBase64.length > 0) {
      if (r.screenshotBase64.length <= MAX_PLUGIN_IMAGE_BASE64_CHARS) {
        const mime = r.screenshotBase64.startsWith("/9j/")
          ? "image/jpeg"
          : r.screenshotBase64.startsWith("iVBOR")
            ? "image/png"
            : input.format === "jpeg" || (op !== "visual_tags" && input.screenshotAfter === true && input.format !== "png")
              ? "image/jpeg"
              : "image/png";
        images.push({ mime, data: r.screenshotBase64 });
      } else {
        imageDroppedNote = `[截图超出体积上限未附带：base64=${r.screenshotBase64.length} chars > ${MAX_PLUGIN_IMAGE_BASE64_CHARS}；请改用 format='jpeg'、降低 quality 或关闭 fullPage 后重试]`;
      }
    }

    const handoffTag = r.ownership === "agentHandoff" ? " [ownership=agentHandoff]" : "";
    const viewportTag = r.viewport ? ` viewport=${r.viewport.width}x${r.viewport.height}` : "";
    const pointTag = r.resolvedPoint
      ? ` resolved=(${r.resolvedPoint.x},${r.resolvedPoint.y},${r.resolvedPoint.coordSpace}${r.resolvedPoint.outOfBounds ? ",OUT_OF_BOUNDS" : ""})`
      : "";
    const statusHeader = `ok=${r.ok}${r.code ? ` code=${r.code}` : ""} spaceId=${r.spaceId} page=${r.page} ownership=${r.ownership}${viewportTag}${pointTag}${handoffTag}`;
    const batchLines =
      Array.isArray(r.batchResults) && r.batchResults.length > 0
        ? `batchResults=${r.batchResults
            .map((b) => `#${b.index + 1}:${b.op}=${b.ok ? "ok" : b.code || "fail"}`)
            .join(", ")}`
        : "";
    const tagLines =
      Array.isArray(r.visualTags) && r.visualTags.length > 0
        ? `[Visual Tags (${r.visualTags.length}, 0..1000)]\n${r.visualTags
            .map((t) => `#${String(t.id).padStart(2, "0")} center=(${t.cx},${t.cy}) box=[${t.x},${t.y},${t.width},${t.height}]`)
            .join("\n")}`
        : r.visualTags
          ? "[Visual Tags (0)]"
          : "";
    const diffLine = r.visualDiff
      ? `visualDiff=changed:${r.visualDiff.changed} relevant:${r.visualDiff.relevant} bodyChanged:${r.visualDiff.bodyChanged} targetChanged:${r.visualDiff.targetChanged} changedRatio:${r.visualDiff.changedRatio} digest:${r.visualDiff.digest}${r.visualDiff.baselineDigest ? ` baseline:${r.visualDiff.baselineDigest}` : ""}`
      : "";
    const verifyLine = r.verified
      ? `verified=${r.verified.satisfied ? "satisfied" : "failed"} reason=${r.verified.reason}`
      : "";
    const tabsLine =
      Array.isArray(r.tabs) && op === "tabs"
        ? `tabs=${r.tabs.map((t) => `${t.active ? "*" : ""}${t.label}:${t.title || t.url}`).join(" | ")}`
        : "";
    const spacesLine =
      Array.isArray(r.spaces) && op === "spaces"
        ? `spaces=${JSON.stringify(r.spaces)}`
        : "";
    const savedStateLine = r.savedState
      ? `savedState=${JSON.stringify(r.savedState)}`
      : "";
    const payloadLine =
      op === "describe" && r.value !== undefined
        ? JSON.stringify(r.value)
        : op === "timeline" && r.timeline
          ? JSON.stringify(r.timeline)
          : op === "net_list" && r.requests
            ? JSON.stringify(r.requests)
            : op === "net_body" && r.networkBody
              ? JSON.stringify(r.networkBody)
              : "";

    const summaryLines = [
      statusHeader,
      r.handoffReason ? `handoffReason=${r.handoffReason}` : "",
      r.url ? `url=${r.url}` : "",
      r.title ? `title=${r.title}` : "",
      r.note ? `note=${r.note}` : "",
      savedStateLine,
      spacesLine,
      batchLines,
      verifyLine,
      diffLine,
      tabsLine,
      images.length ? `[已附带 ${images[0]!.mime} 截图]` : imageDroppedNote,
      tagLines,
      payloadLine ? payloadLine.slice(0, MAX_OUTPUT_CHARS) : "",
      r.snapshot ? `\n${r.snapshot.slice(0, MAX_OUTPUT_CHARS)}` : "",
    ]
      .filter(Boolean)
      .join("\n")
      .slice(0, MAX_OUTPUT_CHARS);
    const stepTarget = (() => {
      if (typeof input.target === "string" && input.target.trim()) return input.target.trim().slice(0, 48);
      if (typeof input.x === "number" && typeof input.y === "number") {
        return `(${Math.round(input.x)}, ${Math.round(input.y)})`;
      }
      if (typeof input.url === "string" && input.url.trim()) {
        try {
          const u = new URL(input.url.trim());
          return `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 52);
        } catch {
          return input.url.trim().slice(0, 52);
        }
      }
      if (op === "batch" && Array.isArray(input.actions)) return `${input.actions.length} 步`;
      if (op === "press") {
        const ks = Array.isArray(input.keys) ? input.keys.join("+") : typeof input.key === "string" ? input.key : "";
        if (ks) return ks.slice(0, 28);
      }
      if ((op === "wait" || op === "press") && typeof input.durationMs === "number" && input.durationMs > 0) {
        return input.durationMs >= 1000 ? `${(input.durationMs / 1000).toFixed(1).replace(/\.0$/, "")}s` : `${Math.round(input.durationMs)}ms`;
      }
      if (typeof input.text === "string" && input.text.trim()) return `「${input.text.trim().slice(0, 24)}」`;
      if (typeof input.direction === "string" && input.direction.trim()) return input.direction.trim();
      if (r.url) {
        try {
          return new URL(r.url).hostname.slice(0, 40);
        } catch {
          // ignore
        }
      }
      return "";
    })();
    return {
      out: summaryLines,
      step: stepTarget ? `浏览器 ${op} ${stepTarget}` : `浏览器 ${op}`,
      ...(images.length ? { images } : {}),
    };
  }

  if (name === "browser_run") {
    if (!deps.plugins.browser) throw new Error("AI 浏览器操作插件未开启，请先在「设置 › 插件中心」启用");
    const script = typeof input.script === "string" ? input.script : "";
    if (!script.trim()) throw new Error("需要 script");
    const explicitRunSpaceId =
      typeof input.spaceId === "string" && input.spaceId.trim() ? input.spaceId.trim() : undefined;
    const id = resolveBrowserDevice(input.device, explicitRunSpaceId, deps);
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
        ...(() => {
          const sid =
            (typeof input.spaceId === "string" && input.spaceId.trim()) ||
            deps.getPinnedBrowserSpace?.(id);
          return sid ? { spaceId: sid } : {};
        })(),
        ...(typeof input.timeoutMs === "number" ? { timeoutMs: input.timeoutMs } : {}),
        ...(deps.ownerDelegatedBrowserResume === true ? { ownerDelegatedResume: true } : {}),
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
    const explicitNetSpaceId =
      typeof input.spaceId === "string" && input.spaceId.trim() ? input.spaceId.trim() : undefined;
    const id = resolveBrowserDevice(input.device, explicitNetSpaceId, deps);
    if (action === "clear") {
      const hold = deps.requireConfirm(
        `browser_net:${id}:clear`,
        `清空「${deps.deviceName(id)}」AI 浏览器的网络抓包记录`,
        input.confirmed === true,
      );
      if (hold) return { out: hold, step: "等待确认清空网络抓包" };
    }
    const r = await deps.callHost<Record<string, unknown>>(
      id,
      "browser.net",
      {
        action,
        ...(() => {
          const sid =
            (typeof input.spaceId === "string" && input.spaceId.trim()) ||
            deps.getPinnedBrowserSpace?.(id);
          return sid ? { spaceId: sid } : {};
        })(),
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

  if (name === "run_action_chain") {
    if (deps.actionChainEnabled !== true) {
      throw new Error("行动链快决策插件（实验性）未开启，请先在「设置 › 扩展」启用");
    }
    const rawParams: ActionChainRunParams = {
      goal: input.goal as ActionChainRunParams["goal"],
      ...(input.actions !== undefined ? { actions: input.actions as ActionChainRunParams["actions"] } : {}),
      ...(input.target !== undefined ? { target: input.target as ActionChainRunParams["target"] } : {}),
      ...(deps.actionChainBackend ? { backend: deps.actionChainBackend } : {}),
    };
    const normalized = validateAndNormalizeActionChainParams(rawParams);
    // Security invariant: an LLM tool caller may strengthen safety (additive extraRiskKeywords),
    // but may NEVER disable or weaken core desktop safety gates or inject allowDestructive=true.
    const hardenedActions = normalized.actions.map((act) => {
      const { allowDestructive: _stripped, ...safeAct } = act;
      return safeAct;
    });
    const hardenedParams: ActionChainRunParams = {
      goal: {
        objective: normalized.goal.objective,
        doneCriteria: normalized.goal.doneCriteria,
        antiCriteria: normalized.goal.antiCriteria,
        ...(normalized.goal.verifyExpect ? { verifyExpect: normalized.goal.verifyExpect } : {}),
        textSlots: normalized.goal.textSlots,
        maxSteps: normalized.budgets.maxSteps,
        maxWallMs: normalized.budgets.maxWallMs,
        safetyPolicy: {
          blockDestructive: true,
          allowDestructive: false,
          blockPayment: true,
          blockAuthOrPassword: true,
          blockExternalSend: true,
          requireWindowFocusMatch: true,
          mouseWinsAbort: true,
          restoreCursorOnDone: normalized.goal.safetyPolicy.restoreCursorOnDone,
          extraRiskKeywords: normalized.goal.safetyPolicy.extraRiskKeywords,
        },
      },
      actions: hardenedActions,
      target: normalized.target,
      ...(deps.actionChainBackend ? { backend: deps.actionChainBackend } : {}),
      budgets: normalized.budgets,
    };
    const id = deps.resolveDevice(input.device);
    const gate = deps.requireConfirm(
      `action_chain:${id}:${normalized.goal.objective.slice(0, 48)}`,
      `在「${deps.deviceName(id)}」上执行行动链任务：${normalized.goal.objective.slice(0, 80)}`,
      input.confirmed === true,
    );
    if (gate) return { out: gate, step: "等确认执行行动链" };

    const rpcTimeoutMs = Math.max(30_000, normalized.budgets.maxWallMs + 10_000);
    const rpcPayload: Record<string, unknown> = {
      ...(hardenedParams as unknown as Record<string, unknown>),
      ...(deps.actionChainApiKey ? { _apiKey: deps.actionChainApiKey } : {}),
    };
    const signal = deps.signal;
    let cancelSent = false;
    const fireActionChainCancel = () => {
      if (cancelSent) return;
      cancelSent = true;
      if (deps.cancelActionChain) {
        void Promise.resolve(deps.cancelActionChain(id)).catch(() => {});
      } else {
        void deps.callHost(id, "actionChain.cancel", {}, 5_000).catch(() => {});
      }
    };
    if (signal?.aborted) {
      fireActionChainCancel();
      throw new Error("cancelled");
    }
    const secrets = deps.actionChainApiKey ? [deps.actionChainApiKey] : [];
    let onAbort: (() => void) | undefined;
    let res: ActionChainRunResult;
    try {
      const runPromise = deps.callHost<ActionChainRunResult>(id, "actionChain.run", rpcPayload, rpcTimeoutMs);
      res = await (signal
        ? new Promise<ActionChainRunResult>((resolve, reject) => {
            onAbort = () => {
              fireActionChainCancel();
              runPromise.catch(() => {});
              reject(new Error("cancelled"));
            };
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
            runPromise.then(resolve, reject);
          })
        : runPromise);
      res = redactPluginSecretsDeep(res, secrets);
    } catch (err) {
      throw new Error(redactPluginSecrets(err instanceof Error ? err.message : String(err), secrets));
    } finally {
      if (onAbort && signal) {
        signal.removeEventListener("abort", onAbort);
      }
    }

    const lines = [
      `状态：${res.status}${res.handoffSignal ? ` ${res.handoffSignal}` : res.status === "handoff_required" ? ` ${ACTION_CHAIN_HANDOFF_SIGNAL}` : ""}`,
      `结论：${res.summary}`,
      `步数：${res.stepsExecuted} 步 · 耗时：${Math.round(res.elapsedMs)} ms` +
        (res.metrics ? `（观测 P50 ${res.metrics.observeP50Ms}ms / 决策 P50 ${res.metrics.decisionP50Ms}ms / 稳定早退 ${res.metrics.earlyExitSettles} 次）` : ""),
      res.finalApp || res.finalWindowTitle ? `当前窗口：${res.finalApp ?? ""} ${res.finalWindowTitle ?? ""}`.trim() : "",
      res.reason ? `原因码：${res.reason}` : "",
    ].filter(Boolean);

    return {
      out: lines.join("\n").slice(0, MAX_OUTPUT_CHARS),
      step: res.status === "handoff_required" ? "行动链触发人工移交" : `执行行动链（${res.stepsExecuted} 步）`,
    };
  }

  if (name === "tea_list_peers" || name === "tea_ask_peer") {
    const runtime = deps.teaTools !== undefined ? deps.teaTools : getActiveTeaToolsRuntime();
    return executeTeaSocialTool(name, input, runtime);
  }

  const sdkRuntime = deps.pluginRuntime ?? getDefaultAssistantPluginRuntime();
  if (sdkRuntime.hasTool(name)) {
    const sdkRes = await sdkRuntime.executeTool(name, input, deps.plugins, deps.imageLease);
    if (sdkRes) return {
      out: sdkRes.out,
      step: sdkRes.step ?? `调用了 ${name}`,
      ...(sdkRes.images?.length ? { images: sdkRes.images } : {}),
      ...(sdkRes.media?.length ? { media: sdkRes.media } : {}),
    };
  }

  return null;
}
