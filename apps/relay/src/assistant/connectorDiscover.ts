/**
 * SSRF-Safe Site Feed Auto-Discovery (RSS/Atom), Custom API Reachability Probe,
 * and Verified Provider Preset Resolver for zero-friction connector onboarding.
 */
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import {
  getConnectorQuickAuthMeta,
  getConnectorSetupTemplate,
  hasUnsafeEndpointCredentials,
  normalizeConnectorKind,
  redactSecretPatterns,
  type AssistantConnectorConfig,
  type AssistantConnectorKind,
  type ConnectorDiscoverResult,
  type ConnectorSetupConfiguredVia,
} from "@herdr-pocket/protocol";
import { ConfigError } from "./configContract.ts";
import { assertPublicHttpUrl, type LookupFn } from "./publicWeb.ts";

export const RSS_DISCOVER_TIMEOUT_MS = 8_000;
export const RSS_DISCOVER_MAX_HTML_BYTES = 512 * 1024;
const CUSTOM_API_PROBE_TIMEOUT_MS = 6_000;
const MAX_CUSTOM_API_PROBE_BYTES = 32 * 1024;
const MAX_RESPONSE_HEADERS_BYTES = 16 * 1024;
const MAX_TITLE_CHARS = 120;
const MAX_ERROR_CHARS = 180;
const FEED_SNIFF_HEAD_CHARS = 2_048;
const FEED_SNIFF_BODY_CHARS = 16_384;
const RSS_FEED_TYPES = new Set(["application/rss+xml", "application/atom+xml", "application/rdf+xml"]);

class DiscoveryLimitError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DiscoveryLimitError";
    this.code = code;
  }
}

export interface PersistDiscoveredConnectorOpts {
  kind: AssistantConnectorKind;
  label: string;
  endpoint?: string;
  accountHint?: string;
  note?: string;
  lastTestMessage: string;
  actor: string;
  configuredVia: ConnectorSetupConfiguredVia;
  targetSetupId?: string;
  matchByEndpoint?: boolean;
}

export interface ConnectorDiscoverDeps {
  lookup: LookupFn;
  fetchImpl?: typeof fetch;
  persistConnector: (opts: PersistDiscoveredConnectorOpts) => AssistantConnectorConfig;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function parseTagAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null);
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    const key = m[1]!.toLowerCase();
    const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (key !== "__proto__" && key !== "constructor" && key !== "prototype") attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

function extractTitleFromMarkup(markup: string): string | undefined {
  const m = /<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(markup);
  if (!m?.[1]) return undefined;
  const clean = decodeHtmlEntities(m[1].replace(/<[^>]+>/g, " "));
  return clean ? clean.slice(0, MAX_TITLE_CHARS) : undefined;
}

function isDirectFeedBody(body: string, contentType: string): boolean {
  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes("rss+xml") || lowerCt.includes("atom+xml") || lowerCt.includes("rdf+xml")) return true;
  return /<(?:rss|feed|rdf:RDF)\b/i.test(body.slice(0, FEED_SNIFF_HEAD_CHARS)) &&
    /<(?:channel|entry|item)\b/i.test(body.slice(0, FEED_SNIFF_BODY_CHARS));
}

function extractAlternateFeedLinks(html: string): Array<{ href: string; title?: string }> {
  const found: Array<{ href: string; title?: string }> = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const attrs = parseTagAttrs(tag);
    const relTokens = (attrs.rel ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const typeBase = (attrs.type ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
    if (!relTokens.includes("alternate") || !RSS_FEED_TYPES.has(typeBase)) continue;
    if (attrs.href) found.push({ href: attrs.href, ...(attrs.title ? { title: attrs.title.slice(0, MAX_TITLE_CHARS) } : {}) });
  }
  return found;
}

function normalizeUserUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function safeErrorText(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const clean = redactSecretPatterns(raw).replace(/[\r\n]+/g, " ").trim();
  return clean ? clean.slice(0, MAX_ERROR_CHARS) : fallback;
}

async function readStreamCapped(res: Response, maxBytes: number): Promise<string> {
  const lenHeader = res.headers.get("content-length");
  if (lenHeader && Number.isFinite(Number(lenHeader)) && Number(lenHeader) > maxBytes) {
    throw new DiscoveryLimitError("response_too_large", "网页体积超过安全上限（512 KB），请直接填入订阅源地址");
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new DiscoveryLimitError("response_too_large", "网页体积超过安全上限（512 KB），请直接填入订阅源地址");
    return buf.toString("utf8");
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      total += value.byteLength;
      if (total > maxBytes) throw new DiscoveryLimitError("response_too_large", "网页体积超过安全上限（512 KB），请直接填入订阅源地址");
      chunks.push(value);
    }
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

async function pinnedPublicHttpGet(opts: {
  rawUrl: string;
  lookup: LookupFn;
  fetchImpl?: typeof fetch;
  timeoutMs: number;
  maxBytes: number;
  accept: string;
}): Promise<{ url: URL; status: number; contentType: string; body: string }> {
  let pinnedIp: string | undefined;
  const checkedUrl = await assertPublicHttpUrl(opts.rawUrl, async (host) => {
    const records = await opts.lookup(host);
    pinnedIp = records[0]?.address;
    return records;
  });

  if (opts.fetchImpl) {
    let res: Response;
    try {
      res = await opts.fetchImpl(checkedUrl.toString(), {
        method: "GET",
        redirect: "error",
        headers: { Accept: opts.accept, "User-Agent": "Herdr-Pocket" },
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/redirect/i.test(msg)) throw new DiscoveryLimitError("redirect_not_allowed", "目标网址发生跳转，请填入跳转后的最终公开地址");
      throw err;
    }
    if (res.status >= 300 && res.status < 400) {
      throw new DiscoveryLimitError("redirect_not_allowed", "目标网址发生跳转，请填入跳转后的最终公开地址");
    }
    const body = await readStreamCapped(res, opts.maxBytes);
    return { url: checkedUrl, status: res.status, contentType: res.headers.get("content-type") ?? "", body };
  }

  const host = checkedUrl.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const address = pinnedIp ?? host;
  if (!isIP(address)) throw new DiscoveryLimitError("invalid_address", "域名未解析到有效公网地址");
  const secure = checkedUrl.protocol === "https:";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  timer.unref?.();

  try {
    return await new Promise<{ url: URL; status: number; contentType: string; body: string }>((resolve, reject) => {
      const client = secure ? https : http;
      const req = client.request(
        {
          hostname: address,
          ...(checkedUrl.port ? { port: Number(checkedUrl.port) } : {}),
          ...(secure && !isIP(host) ? { servername: host } : {}),
          headers: { Host: checkedUrl.host, Accept: opts.accept, "User-Agent": "Herdr-Pocket" },
          method: "GET",
          path: checkedUrl.pathname + checkedUrl.search,
          agent: false,
          maxHeaderSize: MAX_RESPONSE_HEADERS_BYTES,
          signal: controller.signal,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.destroy();
            reject(new DiscoveryLimitError("redirect_not_allowed", "目标网址发生跳转，请填入跳转后的最终公开地址"));
            return;
          }
          const lenHdr = res.headers["content-length"];
          if (lenHdr && Number.isFinite(Number(lenHdr)) && Number(lenHdr) > opts.maxBytes) {
            res.destroy();
            reject(new DiscoveryLimitError("response_too_large", "网页体积超过安全上限（512 KB），请直接填入订阅源地址"));
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.byteLength;
            if (total > opts.maxBytes) {
              res.destroy();
              reject(new DiscoveryLimitError("response_too_large", "网页体积超过安全上限（512 KB），请直接填入订阅源地址"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const ct = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : "";
            resolve({ url: checkedUrl, status, contentType: ct, body: Buffer.concat(chunks).toString("utf8") });
          });
          res.on("error", reject);
        },
      );
      req.once("error", reject);
      req.end();
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function runConnectorDiscovery(
  raw: { connectorKind?: unknown; url?: unknown; presetId?: unknown; setupId?: unknown; label?: unknown; autoConnect?: unknown; source?: unknown },
  actor: string,
  deps: ConnectorDiscoverDeps,
): Promise<ConnectorDiscoverResult> {
  const kind = normalizeConnectorKind(raw.connectorKind);
  if (!kind) return { ok: false, connectorKind: "rss", message: "不支持的外部连接类型", errorCode: "unsupported_kind" };
  const setupId = typeof raw.setupId === "string" && raw.setupId.trim() ? raw.setupId.trim().slice(0, 64) : undefined;
  const customLabel = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, 64) : undefined;
  const configuredVia: ConnectorSetupConfiguredVia = raw.source === "settings" ? "settings" : "inline_card";
  const autoConnect = raw.autoConnect === true;
  const rawUrl = typeof raw.url === "string" ? normalizeUserUrlInput(raw.url) : "";
  const presetId = typeof raw.presetId === "string" ? raw.presetId.trim().toLowerCase() : "";

  if (kind === "rss") {
    if (!rawUrl) return { ok: false, connectorKind: "rss", message: "请输入网站地址或 RSS 订阅链接", errorCode: "missing_url" };
    try {
      const fetched = await pinnedPublicHttpGet({
        rawUrl, lookup: deps.lookup, fetchImpl: deps.fetchImpl,
        timeoutMs: RSS_DISCOVER_TIMEOUT_MS, maxBytes: RSS_DISCOVER_MAX_HTML_BYTES,
        accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.9",
      });
      if (fetched.status < 200 || fetched.status >= 300) {
        return { ok: false, connectorKind: "rss", sourceUrl: fetched.url.toString(), message: `目标网站返回 HTTP ${fetched.status}，请确认网址公开可访问`, errorCode: `http_${fetched.status}` };
      }
      let discoveredUrl: string | undefined;
      let rejectedUnsafeCredentialLink = false;
      let title = extractTitleFromMarkup(fetched.body);
      if (isDirectFeedBody(fetched.body, fetched.contentType)) {
        const directStr = fetched.url.toString();
        if (hasUnsafeEndpointCredentials(directStr).unsafe) rejectedUnsafeCredentialLink = true;
        else discoveredUrl = directStr;
      } else {
        for (const cand of extractAlternateFeedLinks(fetched.body)) {
          try {
            const resolved = new URL(cand.href, fetched.url).toString();
            if (hasUnsafeEndpointCredentials(resolved).unsafe) { rejectedUnsafeCredentialLink = true; continue; }
            const checkedFeed = await assertPublicHttpUrl(resolved, deps.lookup);
            discoveredUrl = checkedFeed.toString();
            if (cand.title) title = cand.title;
            break;
          } catch { continue; }
        }
      }
      if (!discoveredUrl) {
        return {
          ok: false, connectorKind: "rss", sourceUrl: fetched.url.toString(),
          message: rejectedUnsafeCredentialLink
            ? "检测到的订阅链接包含敏感查询凭据，已出于安全拦截，请勿在链接中拼接密钥"
            : "未在该网页中检测到 RSS / Atom 订阅链接，请直接填入具体订阅源地址",
          errorCode: rejectedUnsafeCredentialLink ? "unsafe_feed_credentials" : "feed_not_found",
        };
      }
      const feedHost = new URL(discoveredUrl).hostname;
      const resolvedTitle = customLabel || title || feedHost;
      const saved = autoConnect
        ? deps.persistConnector({
            kind: "rss", label: resolvedTitle, endpoint: discoveredUrl, accountHint: feedHost,
            note: "自动识别订阅源", lastTestMessage: "已自动识别订阅源并完成接入", actor, configuredVia,
            ...(setupId ? { targetSetupId: setupId } : {}), matchByEndpoint: true,
          })
        : undefined;
      return {
        ok: true, connectorKind: "rss", sourceUrl: fetched.url.toString(), discoveredUrl, title: resolvedTitle,
        connected: autoConnect, ...(saved ? { connectorId: saved.id } : {}), accountHint: feedHost,
        message: autoConnect ? `已自动识别并接入「${resolvedTitle}」` : `已识别到订阅源：${resolvedTitle}`,
      };
    } catch (err) {
      if (err instanceof DiscoveryLimitError) return { ok: false, connectorKind: "rss", message: err.message, errorCode: err.code };
      if (err instanceof ConfigError) return { ok: false, connectorKind: "rss", message: err.message, errorCode: err.code };
      return { ok: false, connectorKind: "rss", message: safeErrorText(err, "无法访问该网址，请确认是公开可访问的 HTTP/HTTPS 网址"), errorCode: "discover_failed" };
    }
  }

  if (kind === "custom_api") {
    if (!rawUrl) return { ok: false, connectorKind: "custom_api", message: "请输入外部接口基础地址", errorCode: "missing_url" };
    try {
      const checkedBase = await assertPublicHttpUrl(rawUrl, deps.lookup);
      const normalizedBase = checkedBase.toString().replace(/\/+$/, "");
      const probeUrls = checkedBase.pathname && checkedBase.pathname !== "/"
        ? [checkedBase.toString()]
        : [`${normalizedBase}/v1/models`, `${normalizedBase}/health`, checkedBase.toString()];
      let lastStatus = 0;
      let sawRedirect = false;
      let matchedUrl = checkedBase.toString();
      for (const candidate of probeUrls) {
        let res: { url: URL; status: number; contentType: string; body: string };
        try {
          res = await pinnedPublicHttpGet({
            rawUrl: candidate, lookup: deps.lookup, fetchImpl: deps.fetchImpl,
            timeoutMs: CUSTOM_API_PROBE_TIMEOUT_MS, maxBytes: MAX_CUSTOM_API_PROBE_BYTES,
            accept: "application/json, text/plain;q=0.8",
          });
        } catch (err) {
          if (err instanceof DiscoveryLimitError && err.code === "redirect_not_allowed") {
            sawRedirect = true;
            continue;
          }
          throw err;
        }
        lastStatus = res.status;
        if (res.status >= 200 && res.status < 300) { matchedUrl = candidate; break; }
        if (res.status === 401 || res.status === 403) {
          return {
            ok: true, connectorKind: "custom_api", sourceUrl: checkedBase.toString(), discoveredUrl: checkedBase.toString(),
            connected: false, requiresSecret: true, accountHint: checkedBase.hostname,
            message: "接口地址可达但需要鉴权密钥，已为你自动填好地址，请在下方填入密钥完成接入",
          };
        }
      }
      if (lastStatus < 200 || lastStatus >= 300) {
        if (sawRedirect && lastStatus === 0) {
          return { ok: false, connectorKind: "custom_api", sourceUrl: checkedBase.toString(), message: "目标接口地址发生跳转，请填入跳转后的最终公开地址", errorCode: "redirect_not_allowed" };
        }
        return { ok: false, connectorKind: "custom_api", sourceUrl: checkedBase.toString(), message: `探测外部接口返回 HTTP ${lastStatus}，请核对地址后重试`, errorCode: `http_${lastStatus}` };
      }
      const host = checkedBase.hostname;
      const saved = autoConnect
        ? deps.persistConnector({
            kind: "custom_api", label: customLabel || host, endpoint: checkedBase.toString(), accountHint: host,
            note: `探测地址：${matchedUrl}`, lastTestMessage: "接口探测可达并完成接入", actor, configuredVia,
            ...(setupId ? { targetSetupId: setupId } : {}), matchByEndpoint: true,
          })
        : undefined;
      return {
        ok: true, connectorKind: "custom_api", sourceUrl: checkedBase.toString(), discoveredUrl: matchedUrl, title: customLabel || host,
        connected: autoConnect, ...(saved ? { connectorId: saved.id } : {}), accountHint: host,
        message: autoConnect ? `接口探测通过，已接入「${customLabel || host}」` : "接口探测通过，可立即接入",
      };
    } catch (err) {
      if (err instanceof DiscoveryLimitError) return { ok: false, connectorKind: "custom_api", message: err.message, errorCode: err.code };
      return { ok: false, connectorKind: "custom_api", message: safeErrorText(err, "无法探测该接口地址，请确认其为公开可访问地址"), errorCode: "probe_failed" };
    }
  }

  const meta = getConnectorQuickAuthMeta(kind);
  const presets = [...(meta.quickAuthPresets ?? [])];
  if (presetId) {
    const matched = presets.find((p) => p.id === presetId);
    if (!matched) return { ok: false, connectorKind: kind, presets, message: "未找到对应的服务商预设", errorCode: "preset_not_found" };
    return {
      ok: true, connectorKind: kind, ...(matched.endpoint ? { discoveredUrl: matched.endpoint } : {}),
      title: matched.label, presets, connected: false, requiresSecret: true,
      message: matched.hint || `已为你自动填充 ${matched.label} 标准服务参数`,
    };
  }
  if (kind === "calendar" && rawUrl) {
    try {
      const res = await pinnedPublicHttpGet({
        rawUrl, lookup: deps.lookup, fetchImpl: deps.fetchImpl,
        timeoutMs: CUSTOM_API_PROBE_TIMEOUT_MS, maxBytes: RSS_DISCOVER_MAX_HTML_BYTES,
        accept: "text/calendar, application/xml, text/plain;q=0.8",
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: true, connectorKind: "calendar", sourceUrl: res.url.toString(), discoveredUrl: res.url.toString(), presets, connected: false, requiresSecret: true, message: "日历地址可达但需要访问凭据，已为你自动填好地址，请在下方填入密码完成接入" };
      }
      if (res.status < 200 || res.status >= 300) {
        return { ok: false, connectorKind: "calendar", presets, message: `日历地址返回 HTTP ${res.status}`, errorCode: `http_${res.status}` };
      }
      const host = res.url.hostname;
      const saved = autoConnect
        ? deps.persistConnector({
            kind: "calendar", label: customLabel || `${host} 日历`, endpoint: res.url.toString(), accountHint: host,
            lastTestMessage: "外部日历自动探测并接入成功", actor, configuredVia,
            ...(setupId ? { targetSetupId: setupId } : {}), matchByEndpoint: true,
          })
        : undefined;
      return {
        ok: true, connectorKind: "calendar", sourceUrl: res.url.toString(), discoveredUrl: res.url.toString(),
        title: customLabel || `${host} 日历`, presets, connected: autoConnect, ...(saved ? { connectorId: saved.id } : {}),
        accountHint: host, message: autoConnect ? "外部日历已自动探测并接入" : "日历地址探测通过",
      };
    } catch (err) {
      if (err instanceof DiscoveryLimitError) return { ok: false, connectorKind: "calendar", presets, message: err.message, errorCode: err.code };
      return { ok: false, connectorKind: "calendar", presets, message: safeErrorText(err, "无法探测该日历地址"), errorCode: "discover_failed" };
    }
  }
  return {
    ok: true, connectorKind: kind, ...(meta.quickAuthUrl ? { discoveredUrl: meta.quickAuthUrl } : {}),
    title: getConnectorSetupTemplate(kind).title, presets, connected: false, message: meta.quickAuthActionLabel,
  };
}
