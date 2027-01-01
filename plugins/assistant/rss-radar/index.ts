import {
  defineAssistantPlugin,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../../packages/protocol/src/public/plugin-sdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

const RSS_FETCH_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_ITEMS = 10;
const MAX_FEEDS_PER_DIGEST = 6;

export interface ParsedFeedItem {
  title: string;
  link: string;
  publishedAt?: string;
  summary?: string;
  source?: string;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTag(block: string, tag: string): string {
  const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i").exec(block);
  return m?.[1] ? decodeXmlEntities(m[1]) : "";
}

function extractAtomLink(block: string): string {
  const hrefMatch = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*>/i.exec(block);
  if (hrefMatch?.[1]) return hrefMatch[1].trim();
  return extractTag(block, "link");
}

function parseFeedXml(xml: string, limit: number): { feedTitle: string; items: ParsedFeedItem[] } {
  const isAtom = /<feed\b/i.test(xml) && /<entry\b/i.test(xml);
  const feedTitle = extractTag(xml, "title") || "订阅源";
  const items: ParsedFeedItem[] = [];

  if (isAtom) {
    const entryRe = /<entry\b[\s\S]*?<\/entry>/gi;
    let m: RegExpExecArray | null;
    while ((m = entryRe.exec(xml)) !== null && items.length < limit) {
      const block = m[0];
      const title = extractTag(block, "title");
      const link = extractAtomLink(block);
      const publishedAt = extractTag(block, "updated") || extractTag(block, "published") || undefined;
      const summary = (extractTag(block, "summary") || extractTag(block, "content")).slice(0, 260) || undefined;
      if (title) items.push({ title, link, publishedAt, summary, source: feedTitle });
    }
  } else {
    const itemRe = /<item\b[\s\S]*?<\/item>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(xml)) !== null && items.length < limit) {
      const block = m[0];
      const title = extractTag(block, "title");
      const link = extractTag(block, "link");
      const publishedAt = extractTag(block, "pubDate") || extractTag(block, "dc:date") || undefined;
      const summary = extractTag(block, "description").slice(0, 260) || undefined;
      if (title) items.push({ title, link, publishedAt, summary, source: feedTitle });
    }
  }

  return { feedTitle, items };
}

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "rss_fetch_feed",
      description: "安全拉取公开 RSS 2.0 / Atom 1.0 订阅源并解析条目列表（自动执行 SSRF 防护拦截内网地址）。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          url: { type: "string", description: "公开 RSS 或 Atom 订阅地址" },
          limit: { type: "number", description: "最多返回条目数（1–30，默认 10）" },
        },
        required: ["url"],
      },
      async execute(input, ctx) {
        const url = typeof input.url === "string" ? input.url.trim() : "";
        if (!url) throw new Error("需要提供订阅源地址 url");
        const cfgLimit = Number(ctx.getConfig("maxItemsPerFeed"));
        const limit =
          typeof input.limit === "number" && Number.isFinite(input.limit)
            ? Math.max(1, Math.min(30, Math.round(input.limit)))
            : Number.isFinite(cfgLimit) && cfgLimit > 0
              ? Math.max(1, Math.min(30, Math.round(cfgLimit)))
              : DEFAULT_MAX_ITEMS;

        const res = await ctx.fetchSafe(url, {
          method: "GET",
          headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9" },
          timeoutMs: RSS_FETCH_TIMEOUT_MS,
        });
        if (!res.ok) {
          throw new Error(`拉取 RSS 订阅失败（HTTP ${res.status}）`);
        }
        const xml = await res.text();
        const parsed = parseFeedXml(xml, limit);
        return {
          out: JSON.stringify({
            ok: true,
            url: res.finalUrl,
            feedTitle: parsed.feedTitle,
            count: parsed.items.length,
            items: parsed.items,
          }),
          step: `拉取了「${parsed.feedTitle}」（${parsed.items.length} 条）`,
          data: {
            url: res.finalUrl,
            feedTitle: parsed.feedTitle,
            count: parsed.items.length,
            items: parsed.items,
          },
        };
      },
    },
    {
      name: "rss_digest_topics",
      description: "聚合多个 RSS 订阅源或已有条目列表，按主题词筛选并去重生成热点速览。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          urls: { type: "array", items: { type: "string" }, description: "可选 RSS/Atom 地址列表（省略时使用默认订阅）" },
          items: {
            type: "array",
            description: "可选直接传入的条目列表",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                link: { type: "string" },
                summary: { type: "string" },
                source: { type: "string" },
              },
              required: ["title"],
            },
          },
          topicFilter: { type: "string", description: "可选主题关键词过滤" },
          limit: { type: "number", description: "汇总条数上限（默认 12）" },
        },
      },
      async execute(input, ctx) {
        const limit =
          typeof input.limit === "number" && Number.isFinite(input.limit)
            ? Math.max(1, Math.min(40, Math.round(input.limit)))
            : 12;
        const topicFilter =
          typeof input.topicFilter === "string" && input.topicFilter.trim()
            ? input.topicFilter.trim().toLowerCase()
            : "";

        const collected: ParsedFeedItem[] = [];
        if (Array.isArray(input.items)) {
          for (const raw of input.items as Array<Record<string, unknown>>) {
            if (typeof raw?.title === "string" && raw.title.trim()) {
              collected.push({
                title: raw.title.trim(),
                link: typeof raw.link === "string" ? raw.link.trim() : "",
                summary: typeof raw.summary === "string" ? raw.summary.trim() : undefined,
                source: typeof raw.source === "string" ? raw.source.trim() : undefined,
              });
            }
          }
        }

        const defaultFeedsRaw = typeof ctx.getConfig("defaultFeeds") === "string" ? String(ctx.getConfig("defaultFeeds")) : "";
        const defaultUrls = defaultFeedsRaw
          .split(/[\n,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const urls = (
          Array.isArray(input.urls)
            ? input.urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
            : collected.length === 0
              ? defaultUrls
              : []
        ).slice(0, MAX_FEEDS_PER_DIGEST);

        for (const feedUrl of urls) {
          const res = await ctx.fetchSafe(feedUrl, { method: "GET", timeoutMs: RSS_FETCH_TIMEOUT_MS });
          if (!res.ok) continue;
          const parsed = parseFeedXml(await res.text(), limit);
          collected.push(...parsed.items);
        }

        const seen = new Set<string>();
        const deduped: ParsedFeedItem[] = [];
        for (const item of collected) {
          const key = (item.link || item.title).toLowerCase();
          if (seen.has(key)) continue;
          if (topicFilter) {
            const hay = `${item.title} ${item.summary ?? ""} ${item.source ?? ""}`.toLowerCase();
            if (!hay.includes(topicFilter)) continue;
          }
          seen.add(key);
          deduped.push(item);
          if (deduped.length >= limit) break;
        }

        return {
          out: JSON.stringify({
            ok: true,
            topicFilter: topicFilter || undefined,
            total: deduped.length,
            items: deduped,
          }),
          step: `聚合了 ${deduped.length} 条订阅热点`,
          data: { total: deduped.length, items: deduped },
        };
      },
    },
  ],
  promptHint() {
    return "rss_fetch_feed / rss_digest_topics（RSS 热点雷达：安全拉取公开 RSS/Atom 订阅并按主题聚合，可供晨晚报联动调用）";
  },
  healthCheck() {
    return { ok: true, state: "ready", message: "RSS 解析器与 SSRF 防护已就绪" };
  },
});

export default manifest;
