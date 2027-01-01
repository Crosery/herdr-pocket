/**
 * Multi-provider web search and enhanced web fetch for Xiaoyang Assistant.
 *
 * Aligns with OMP's web search / fetch fallback chain (`brave`, `exa`, `tavily`,
 * `perplexity`, `firecrawl`, `jina`, `searxng`, `duckduckgo`) and routes every
 * outbound HTTP request through `safeFetchPublic` (SSRF & private-IP guard).
 */
import { resolveRelaySubpathUrl } from "@herdr-pocket/protocol";
import { htmlToPlainText, safeFetchPublic, type LookupFn } from "./publicWeb.ts";

export type WebSearchProviderId =
  | "brave"
  | "exa"
  | "tavily"
  | "perplexity"
  | "firecrawl"
  | "jina"
  | "searxng"
  | "duckduckgo";

export const ALL_WEB_SEARCH_PROVIDERS: readonly WebSearchProviderId[] = [
  "brave",
  "exa",
  "tavily",
  "perplexity",
  "firecrawl",
  "jina",
  "searxng",
  "duckduckgo",
] as const;

export const DEFAULT_WEB_SEARCH_ORDER: readonly WebSearchProviderId[] = [
  "brave",
  "exa",
  "tavily",
  "perplexity",
  "firecrawl",
  "jina",
  "searxng",
  "duckduckgo",
] as const;

export type WebFetchMode = "auto" | "direct";

export interface WebSearchKeys {
  brave?: string;
  exa?: string;
  tavily?: string;
  perplexity?: string;
  firecrawl?: string;
  jina?: string;
  searxngUrl?: string;
}

export interface WebSearchConfig {
  order: WebSearchProviderId[];
  fetchMode: WebFetchMode;
  keys: WebSearchKeys;
}

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  published?: string;
}

export interface WebSearchResponse {
  provider: WebSearchProviderId;
  query: string;
  hits: WebSearchHit[];
  answer?: string;
  tried: Array<{ provider: WebSearchProviderId; error: string }>;
}

/** Realistic standard browser User-Agent so upstream search engines and documentation sites do not 403 on bare bot headers. */
export const WEB_SEARCH_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const USER_AGENT = WEB_SEARCH_USER_AGENT;
const MAX_WEB_SEARCH_RESULTS = 8;
const DEFAULT_WEB_SEARCH_RESULTS = 5;
const MAX_SNIPPET_CHARS = 360;
const MAX_OUTPUT_CHARS = 8000;
const MIN_DIRECT_HTML_CHARS = 180;

export function parseWebSearchOrder(raw: string | readonly string[] | undefined): WebSearchProviderId[] {
  const tokens = (
    Array.isArray(raw)
      ? raw
      : typeof raw === "string"
        ? raw.split(/[\s,]+/)
        : []
  )
    .map((s) =>
      String(s)
        .trim()
        .toLowerCase()
        .replace(/^web\//, ""),
    )
    .filter(Boolean);
  const validSet = new Set<string>(ALL_WEB_SEARCH_PROVIDERS);
  const seen = new Set<WebSearchProviderId>();
  const out: WebSearchProviderId[] = [];
  for (const token of tokens) {
    if (!validSet.has(token)) continue;
    const id = token as WebSearchProviderId;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.length > 0 ? out : [...DEFAULT_WEB_SEARCH_ORDER];
}

export function loadWebSearchConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  fileSection?: {
    order?: string[] | string;
    fetchMode?: string;
    braveApiKey?: string;
    exaApiKey?: string;
    tavilyApiKey?: string;
    perplexityApiKey?: string;
    firecrawlApiKey?: string;
    jinaApiKey?: string;
    searxngUrl?: string;
  },
): WebSearchConfig {
  const e = (...names: string[]): string | undefined => {
    for (const name of names) {
      const val = env[name]?.trim();
      if (val) return val;
    }
    return undefined;
  };
  const order = parseWebSearchOrder(e("POCKET_WEB_SEARCH_ORDER") ?? fileSection?.order);
  const rawMode = (e("POCKET_WEB_FETCH_MODE") ?? fileSection?.fetchMode ?? "auto").toLowerCase();
  const fetchMode: WebFetchMode = rawMode === "direct" ? "direct" : "auto";
  const keys: WebSearchKeys = {
    ...(e("POCKET_BRAVE_API_KEY", "BRAVE_API_KEY") ?? fileSection?.braveApiKey
      ? { brave: e("POCKET_BRAVE_API_KEY", "BRAVE_API_KEY") ?? fileSection?.braveApiKey }
      : {}),
    ...(e("POCKET_EXA_API_KEY", "EXA_API_KEY") ?? fileSection?.exaApiKey
      ? { exa: e("POCKET_EXA_API_KEY", "EXA_API_KEY") ?? fileSection?.exaApiKey }
      : {}),
    ...(e("POCKET_TAVILY_API_KEY", "TAVILY_API_KEY") ?? fileSection?.tavilyApiKey
      ? { tavily: e("POCKET_TAVILY_API_KEY", "TAVILY_API_KEY") ?? fileSection?.tavilyApiKey }
      : {}),
    ...(e("POCKET_PERPLEXITY_API_KEY", "PERPLEXITY_API_KEY") ?? fileSection?.perplexityApiKey
      ? { perplexity: e("POCKET_PERPLEXITY_API_KEY", "PERPLEXITY_API_KEY") ?? fileSection?.perplexityApiKey }
      : {}),
    ...(e("POCKET_FIRECRAWL_API_KEY", "FIRECRAWL_API_KEY") ?? fileSection?.firecrawlApiKey
      ? { firecrawl: e("POCKET_FIRECRAWL_API_KEY", "FIRECRAWL_API_KEY") ?? fileSection?.firecrawlApiKey }
      : {}),
    ...(e("POCKET_JINA_API_KEY", "JINA_API_KEY") ?? fileSection?.jinaApiKey
      ? { jina: e("POCKET_JINA_API_KEY", "JINA_API_KEY") ?? fileSection?.jinaApiKey }
      : {}),
    ...(e("POCKET_SEARXNG_URL", "SEARXNG_URL") ?? fileSection?.searxngUrl
      ? { searxngUrl: e("POCKET_SEARXNG_URL", "SEARXNG_URL") ?? fileSection?.searxngUrl }
      : {}),
  };
  return { order, fetchMode, keys };
}

function cleanSnippet(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SNIPPET_CHARS);
}

function decodeHtmlEntity(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .trim();
}

function unwrapDuckDuckGoHref(rawHref: string): string {
  const decoded = decodeHtmlEntity(rawHref);
  try {
    const parsed = new URL(decoded.startsWith("//") ? `https:${decoded}` : decoded);
    const uddg = parsed.searchParams.get("uddg");
    if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
    if (/^https?:\/\//i.test(parsed.toString())) return parsed.toString();
  } catch {
    // ignore malformed href
  }
  return decoded;
}

const DUCKDUCKGO_SNIPPET_PROXIMITY_CHARS = 1200;

export function parseDuckDuckGoHtml(html: string, limit: number): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const resultClassRe = /\bclass=(?:"[^"]*\bresult__a\b[^"]*"|'[^']*\bresult__a\b[^']*')/i;
  const hrefAttrRe = /\bhref=(?:"([^"]+)"|'([^']+)')/i;
  const snippetRe = /<(?:a|div|span)[^>]*class=(?:"[^"]*result__snippet[^"]*"|'[^']*result__snippet[^']*')[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
  const snippets: Array<{ idx: number; text: string }> = [];
  for (const sm of html.matchAll(snippetRe)) {
    snippets.push({ idx: sm.index ?? 0, text: cleanSnippet(sm[1] ?? "") });
  }
  for (const am of html.matchAll(anchorRe)) {
    const attrs = am[1] ?? "";
    if (!resultClassRe.test(attrs)) continue;
    const hrefMatch = hrefAttrRe.exec(attrs);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? "";
    const url = unwrapDuckDuckGoHref(rawHref);
    const title = cleanSnippet(am[2] ?? "");
    if (!url || !/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
    seen.add(url);
    const linkEnd = (am.index ?? 0) + am[0].length;
    const nearby = snippets.find(
      (s) => s.idx > linkEnd && s.idx - linkEnd < DUCKDUCKGO_SNIPPET_PROXIMITY_CHARS,
    );
    hits.push({ title, url, snippet: nearby?.text ?? "" });
    if (hits.length >= limit) break;
  }
  return hits;
}

async function searchBrave(
  query: string,
  count: number,
  apiKey: string,
  io: { fetchImpl?: typeof fetch; lookup?: LookupFn },
): Promise<WebSearchHit[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`;
  const res = await safeFetchPublic(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
      "User-Agent": USER_AGENT,
    },
    lookup: io.lookup,
    fetchImpl: io.fetchImpl,
  });
  const data = JSON.parse(res.text) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string }> };
  };
  return (data.web?.results ?? [])
    .filter((r) => typeof r.url === "string" && r.url)
    .slice(0, count)
    .map((r) => ({
      title: cleanSnippet(r.title || r.url),
      url: r.url!,
      snippet: cleanSnippet(r.description),
      ...(r.age ? { published: r.age } : {}),
    }));
}

async function searchExa(
  query: string,
  count: number,
  apiKey: string,
  io: { fetchImpl?: typeof fetch; lookup?: LookupFn },
): Promise<WebSearchHit[]> {
  const res = await safeFetchPublic("https://api.exa.ai/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-api-key": apiKey,
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({
      query,
      numResults: count,
      type: "auto",
      contents: { highlights: { numSentences: 2 } },
    }),
    lookup: io.lookup,
    fetchImpl: io.fetchImpl,
  });
  const data = JSON.parse(res.text) as {
    results?: Array<{
      title?: string;
      url?: string;
      text?: string;
      highlights?: string[];
      publishedDate?: string;
    }>;
  };
  return (data.results ?? [])
    .filter((r) => typeof r.url === "string" && r.url)
    .slice(0, count)
    .map((r) => ({
      title: cleanSnippet(r.title || r.url),
      url: r.url!,
      snippet: cleanSnippet(r.highlights?.join(" ") || r.text || ""),
      ...(r.publishedDate ? { published: r.publishedDate.slice(0, 10) } : {}),
    }));
}

async function searchTavily(
  query: string,
  count: number,
  apiKey: string,
  io: { fetchImpl?: typeof fetch; lookup?: LookupFn },
): Promise<{ hits: WebSearchHit[]; answer?: string }> {
  const res = await safeFetchPublic("https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: count,
      include_answer: true,
    }),
    lookup: io.lookup,
    fetchImpl: io.fetchImpl,
  });
  const data = JSON.parse(res.text) as {
    answer?: string;
    results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
  };
  const hits = (data.results ?? [])
    .filter((r) => typeof r.url === "string" && r.url)
    .slice(0, count)
    .map((r) => ({
      title: cleanSnippet(r.title || r.url),
      url: r.url!,
      snippet: cleanSnippet(r.content),
      ...(r.published_date ? { published: r.published_date } : {}),
    }));
  return { hits, ...(data.answer ? { answer: cleanSnippet(data.answer) } : {}) };
}

async function searchPerplexity(
  query: string,
  count: number,
  apiKey: string,
  io: { fetchImpl?: typeof fetch; lookup?: LookupFn },
): Promise<{ hits: WebSearchHit[]; answer?: string }> {
  const res = await safeFetchPublic("https://api.perplexity.ai/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({
      model: "sonar",
      messages: [{ role: "user", content: query }],
      max_tokens: 600,
    }),
    lookup: io.lookup,
    fetchImpl: io.fetchImpl,
  });
  const data = JSON.parse(res.text) as {
    citations?: string[];
    choices?: Array<{ message?: { content?: string } }>;
  };
  const answer = cleanSnippet(data.choices?.[0]?.message?.content ?? "");
  const hits: WebSearchHit[] = (data.citations ?? []).slice(0, count).map((url, idx) => ({
    title: `来源 ${idx + 1}`,
    url,
    snippet: "",
  }));
  return { hits, ...(answer ? { answer } : {}) };
}

async function searchFirecrawl(
  query: string,
  count: number,
  apiKey: string,
  io: { fetchImpl?: typeof fetch; lookup?: LookupFn },
): Promise<WebSearchHit[]> {
  const res = await safeFetchPublic("https://api.firecrawl.dev/v1/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({ query, limit: count }),
    lookup: io.lookup,
    fetchImpl: io.fetchImpl,
  });
  const data = JSON.parse(res.text) as {
    data?: Array<{ title?: string; url?: string; description?: string; markdown?: string }>;
  };
  return (data.data ?? [])
    .filter((r) => typeof r.url === "string" && r.url)
    .slice(0, count)
    .map((r) => ({
      title: cleanSnippet(r.title || r.url),
      url: r.url!,
      snippet: cleanSnippet(r.description || r.markdown || ""),
    }));
}

async function searchJina(
  query: string,
  count: number,
  apiKey: string | undefined,
  io: { fetchImpl?: typeof fetch; lookup?: LookupFn },
): Promise<WebSearchHit[]> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await safeFetchPublic(`https://s.jina.ai/?q=${encodeURIComponent(query)}`, {
    method: "GET",
    headers,
    lookup: io.lookup,
    fetchImpl: io.fetchImpl,
  });
  const data = JSON.parse(res.text) as {
    data?: Array<{ title?: string; url?: string; description?: string; content?: string }>;
  };
  return (data.data ?? [])
    .filter((r) => typeof r.url === "string" && r.url)
    .slice(0, count)
    .map((r) => ({
      title: cleanSnippet(r.title || r.url),
      url: r.url!,
      snippet: cleanSnippet(r.description || r.content || ""),
    }));
}

async function searchSearxng(
  query: string,
  count: number,
  baseUrl: string,
  io: { fetchImpl?: typeof fetch; lookup?: LookupFn },
): Promise<WebSearchHit[]> {
  const searchEndpoint = resolveRelaySubpathUrl(baseUrl, "/search");
  if (!searchEndpoint) {
    throw new Error("SearXNG 地址格式无效");
  }
  const target = new URL(searchEndpoint);
  target.searchParams.set("q", query);
  target.searchParams.set("format", "json");
  const res = await safeFetchPublic(target.toString(), {
    method: "GET",
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    lookup: io.lookup,
    fetchImpl: io.fetchImpl,
  });
  const data = JSON.parse(res.text) as {
    results?: Array<{ title?: string; url?: string; content?: string; publishedDate?: string }>;
  };
  return (data.results ?? [])
    .filter((r) => typeof r.url === "string" && r.url)
    .slice(0, count)
    .map((r) => ({
      title: cleanSnippet(r.title || r.url),
      url: r.url!,
      snippet: cleanSnippet(r.content),
      ...(r.publishedDate ? { published: r.publishedDate } : {}),
    }));
}

async function searchDuckDuckGo(
  query: string,
  count: number,
  io: { fetchImpl?: typeof fetch; lookup?: LookupFn },
): Promise<WebSearchHit[]> {
  const res = await safeFetchPublic(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    method: "GET",
    headers: {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8",
      "User-Agent": USER_AGENT,
    },
    lookup: io.lookup,
    fetchImpl: io.fetchImpl,
  });
  return parseDuckDuckGoHtml(res.text, count);
}

/**
 * Runs a multi-provider web search using the configured fallback chain.
 * Providers missing an API key are skipped cleanly without throwing; if an active
 * provider fails or yields zero results, the next eligible provider in order is tried.
 */
export async function runWebSearch(
  rawQuery: string,
  opts: {
    limit?: number;
    config?: WebSearchConfig;
    fetchImpl?: typeof fetch;
    lookup?: LookupFn;
  } = {},
): Promise<WebSearchResponse> {
  const query = rawQuery.trim();
  if (!query) throw new Error("搜索关键词不能为空");
  const limit = Math.max(
    1,
    Math.min(MAX_WEB_SEARCH_RESULTS, Math.round(Number(opts.limit) || DEFAULT_WEB_SEARCH_RESULTS)),
  );
  const cfg = opts.config ?? loadWebSearchConfigFromEnv();
  const order = cfg.order.length ? cfg.order : [...DEFAULT_WEB_SEARCH_ORDER];
  const io = { fetchImpl: opts.fetchImpl, lookup: opts.lookup };
  const tried: Array<{ provider: WebSearchProviderId; error: string }> = [];

  for (const provider of order) {
    try {
      let hits: WebSearchHit[] = [];
      let answer: string | undefined;
      if (provider === "brave") {
        if (!cfg.keys.brave) continue;
        hits = await searchBrave(query, limit, cfg.keys.brave, io);
      } else if (provider === "exa") {
        if (!cfg.keys.exa) continue;
        hits = await searchExa(query, limit, cfg.keys.exa, io);
      } else if (provider === "tavily") {
        if (!cfg.keys.tavily) continue;
        const r = await searchTavily(query, limit, cfg.keys.tavily, io);
        hits = r.hits;
        answer = r.answer;
      } else if (provider === "perplexity") {
        if (!cfg.keys.perplexity) continue;
        const r = await searchPerplexity(query, limit, cfg.keys.perplexity, io);
        hits = r.hits;
        answer = r.answer;
      } else if (provider === "firecrawl") {
        if (!cfg.keys.firecrawl) continue;
        hits = await searchFirecrawl(query, limit, cfg.keys.firecrawl, io);
      } else if (provider === "jina") {
        // Jina search requires an API key in practice on most endpoints; only try when key is set.
        if (!cfg.keys.jina) continue;
        hits = await searchJina(query, limit, cfg.keys.jina, io);
      } else if (provider === "searxng") {
        if (!cfg.keys.searxngUrl) continue;
        hits = await searchSearxng(query, limit, cfg.keys.searxngUrl, io);
      } else if (provider === "duckduckgo") {
        hits = await searchDuckDuckGo(query, limit, io);
      }
      if (hits.length > 0 || answer) {
        return { provider, query, hits, ...(answer ? { answer } : {}), tried };
      }
      tried.push({ provider, error: "无搜索结果" });
    } catch (err) {
      tried.push({ provider, error: (err as Error)?.message || String(err) });
    }
  }

  // If no configured provider in `order` had credentials (zero attempted) and `duckduckgo`
  // was omitted from a custom order, fall back to keyless DuckDuckGo so web search stays usable.
  if (tried.length === 0 && !order.includes("duckduckgo")) {
    try {
      const hits = await searchDuckDuckGo(query, limit, io);
      if (hits.length > 0) {
        return { provider: "duckduckgo", query, hits, tried };
      }
      tried.push({ provider: "duckduckgo", error: "无搜索结果" });
    } catch (err) {
      tried.push({ provider: "duckduckgo", error: (err as Error)?.message || String(err) });
    }
  }

  const summary = tried.map((t) => `${t.provider}: ${t.error}`).join("；");
  throw new Error(summary ? `所有搜索源均未返回结果（${summary}）` : "没有可用的网络搜索源");
}

export function formatWebSearchResponse(res: WebSearchResponse): string {
  const lines: string[] = [`搜索源：${res.provider} | 关键词：${res.query}`];
  if (res.answer) {
    lines.push(`摘要：${res.answer}`);
  }
  if (res.hits.length === 0) {
    lines.push("（未找到匹配网页）");
  } else {
    res.hits.forEach((hit, idx) => {
      lines.push(
        `${idx + 1}. ${hit.title}${hit.published ? ` (${hit.published})` : ""}\n   URL: ${hit.url}${hit.snippet ? `\n   ${hit.snippet}` : ""}`,
      );
    });
  }
  return lines.join("\n").slice(0, MAX_OUTPUT_CHARS);
}

/**
 * Fetches a public webpage and converts it to clean plain text / markdown.
 * When `config.fetchMode === "auto"` (OMP-aligned), falls back to Firecrawl Scrape
 * (when configured) or Jina Reader if direct fetch fails or yields an empty JS shell.
 */
export async function fetchWebpageSmart(
  rawUrl: string,
  opts: {
    config?: WebSearchConfig;
    fetchImpl?: typeof fetch;
    lookup?: LookupFn;
  } = {},
): Promise<{ finalUrl: string; status: number; via: "direct" | "firecrawl" | "jina"; content: string }> {
  const url = rawUrl.trim();
  if (!url) throw new Error("需要 url");
  const cfg = opts.config ?? loadWebSearchConfigFromEnv();
  const io = { fetchImpl: opts.fetchImpl, lookup: opts.lookup };

  let directErr: Error | null = null;
  let directRes: { finalUrl: string; status: number; contentType: string; text: string } | null = null;
  let directClean = "";
  try {
    directRes = await safeFetchPublic(url, {
      method: "GET",
      headers: { "User-Agent": USER_AGENT },
      lookup: io.lookup,
      fetchImpl: io.fetchImpl,
    });
    directClean = htmlToPlainText(directRes.text, directRes.contentType);
    const looksLikeThinJsShell =
      /html|xhtml/i.test(directRes.contentType) && directClean.length < MIN_DIRECT_HTML_CHARS;
    if (!looksLikeThinJsShell || cfg.fetchMode === "direct") {
      return {
        finalUrl: directRes.finalUrl,
        status: directRes.status,
        via: "direct",
        content: directClean || "（页面正文为空）",
      };
    }
  } catch (err) {
    directErr = err as Error;
    if (cfg.fetchMode === "direct") throw directErr;
  }

  // Fallback 1: Firecrawl scrape (renders JS cleanly to Markdown when configured)
  if (cfg.keys.firecrawl) {
    try {
      const fc = await safeFetchPublic("https://api.firecrawl.dev/v1/scrape", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.keys.firecrawl}`,
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify({ url, formats: ["markdown"] }),
        lookup: io.lookup,
        fetchImpl: io.fetchImpl,
      });
      const parsed = JSON.parse(fc.text) as { data?: { markdown?: string; metadata?: { sourceURL?: string } } };
      const md = (parsed.data?.markdown ?? "").trim();
      if (md) {
        return {
          finalUrl: parsed.data?.metadata?.sourceURL || url,
          status: 200,
          via: "firecrawl",
          content: md.slice(0, MAX_OUTPUT_CHARS),
        };
      }
    } catch {
      // fall through to next strategy
    }
  }

  // Fallback 2: Jina Reader when Jina key is explicitly configured
  if (cfg.keys.jina) {
    try {
      const jr = await safeFetchPublic(`https://r.jina.ai/${url}`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${cfg.keys.jina}`,
          "User-Agent": USER_AGENT,
        },
        lookup: io.lookup,
        fetchImpl: io.fetchImpl,
      });
      const txt = jr.text.trim();
      if (txt) {
        return {
          finalUrl: url,
          status: jr.status,
          via: "jina",
          content: txt.slice(0, MAX_OUTPUT_CHARS),
        };
      }
    } catch {
      // fall through
    }
  }

  if (directRes) {
    return {
      finalUrl: directRes.finalUrl,
      status: directRes.status,
      via: "direct",
      content: directClean || "（页面正文为空）",
    };
  }
  throw directErr ?? new Error("网页抓取失败");
}

export interface WebSearchProviderStatusView {
  id: WebSearchProviderId;
  configured: boolean;
  keyless?: boolean;
  hint?: string | null;
  source: "server" | "override" | null;
}

export interface WebSearchSettingsView {
  order: WebSearchProviderId[];
  fetchMode: WebFetchMode;
  providers: WebSearchProviderStatusView[];
}

export function buildWebSearchView(
  serverCfg: WebSearchConfig,
  overrideKeys: WebSearchKeys,
  effectiveOrder: WebSearchProviderId[],
  effectiveFetchMode: WebFetchMode,
): WebSearchSettingsView {
  const hintOf = (val: string | undefined): string | null =>
    val ? (val.length > 8 ? val.slice(-4) : "****") : null;
  const providers: WebSearchProviderStatusView[] = ALL_WEB_SEARCH_PROVIDERS.map((id) => {
    if (id === "duckduckgo") {
      return { id, configured: true, keyless: true, hint: null, source: "server" };
    }
    const keyField = id === "searxng" ? "searxngUrl" : id;
    const ov = overrideKeys[keyField];
    const sv = serverCfg.keys[keyField];
    if (ov) return { id, configured: true, hint: hintOf(ov), source: "override" };
    if (sv) return { id, configured: true, hint: hintOf(sv), source: "server" };
    return { id, configured: false, hint: null, source: null };
  });
  return { order: effectiveOrder, fetchMode: effectiveFetchMode, providers };
}
