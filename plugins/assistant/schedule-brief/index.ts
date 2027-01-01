import {
  defineAssistantPlugin,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../../packages/protocol/src/public/plugin-sdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

const KIND_LABELS: Readonly<Record<string, string>> = {
  morning: "晨报速览",
  evening: "晚报复盘",
  weekly: "周报汇总",
};

interface BriefTaskInput {
  title: string;
  status?: string;
  due?: string;
}

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "brief_compose_digest",
      description:
        "按晨报/晚报/周报结构编排待办任务、关键进展与热点资讯；提供 feedUrls 或默认订阅且已启用 rss-radar 时，自动跨插件调用 rss_fetch_feed 汇入最新资讯。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["morning", "evening", "weekly"], description: "简报类型（默认 morning）" },
          title: { type: "string", description: "自定义标题" },
          tasks: {
            type: "array",
            description: "待办或已完成任务列表",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                status: { type: "string" },
                due: { type: "string" },
              },
              required: ["title"],
            },
          },
          notes: { type: "array", items: { type: "string" }, description: "重点备忘或进展条" },
          feedUrls: { type: "array", items: { type: "string" }, description: "可选联动抓取的 RSS/Atom 地址列表" },
          includeRss: { type: "boolean", description: "是否联动 RSS 雷达抓取资讯（默认读插件开关）" },
          rssLimit: { type: "number", description: "每个订阅源拉取条数（默认 5）" },
        },
      },
      async execute(input, ctx) {
        const kind =
          input.kind === "evening" || input.kind === "weekly" ? input.kind : "morning";
        const heading =
          (typeof input.title === "string" && input.title.trim()) || KIND_LABELS[kind] || "日程简报";
        const style = ctx.getConfig("briefStyle") === "detailed" ? "detailed" : "compact";
        const includeRss =
          typeof input.includeRss === "boolean"
            ? input.includeRss
            : ctx.getConfig("includeRss") !== false;
        const rssLimit =
          typeof input.rssLimit === "number" && Number.isFinite(input.rssLimit)
            ? Math.max(1, Math.min(15, Math.round(input.rssLimit)))
            : 5;

        const tasks: BriefTaskInput[] = Array.isArray(input.tasks)
          ? (input.tasks as Array<Record<string, unknown>>)
              .filter((t) => typeof t?.title === "string" && t.title.trim().length > 0)
              .map((t) => ({
                title: String(t.title).trim(),
                status: typeof t.status === "string" ? t.status.trim() : "open",
                due: typeof t.due === "string" ? t.due.trim() : undefined,
              }))
          : [];
        const notes = Array.isArray(input.notes)
          ? input.notes.filter((n): n is string => typeof n === "string" && n.trim().length > 0).map((n) => n.trim())
          : [];

        const explicitFeeds = Array.isArray(input.feedUrls)
          ? input.feedUrls.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
          : [];
        const defaultFeed =
          typeof ctx.getConfig("defaultFeedUrl") === "string" && String(ctx.getConfig("defaultFeedUrl")).trim()
            ? [String(ctx.getConfig("defaultFeedUrl")).trim()]
            : [];
        const targetFeeds = explicitFeeds.length > 0 ? explicitFeeds : defaultFeed;

        const headlines: Array<{ title: string; link: string; source?: string }> = [];
        const composedSources: string[] = [];

        if (includeRss && targetFeeds.length > 0 && ctx.isPluginEnabled("rss-radar")) {
          for (const feedUrl of targetFeeds.slice(0, 4)) {
            const feedRes = await ctx.invokePluginTool("rss_fetch_feed", {
              url: feedUrl,
              limit: rssLimit,
            });
            const items = Array.isArray(feedRes.data?.items)
              ? (feedRes.data.items as Array<{ title?: string; link?: string; source?: string }>)
              : [];
            for (const it of items) {
              if (it.title) {
                headlines.push({
                  title: it.title,
                  link: it.link ?? "",
                  source: it.source,
                });
              }
            }
            if (typeof feedRes.data?.feedTitle === "string") {
              composedSources.push(feedRes.data.feedTitle);
            }
          }
        }

        const openTasks = tasks.filter((t) => t.status !== "done");
        const doneTasks = tasks.filter((t) => t.status === "done");

        const lines: string[] = [`# ${heading}`];
        if (openTasks.length > 0) {
          lines.push("\n## 待处理事项");
          for (const t of openTasks) {
            lines.push(`- ${t.title}${t.due ? `（截止 ${t.due}）` : ""}`);
          }
        }
        if (doneTasks.length > 0) {
          lines.push("\n## 已完成进展");
          for (const t of doneTasks) {
            lines.push(`- ${t.title}`);
          }
        }
        if (notes.length > 0) {
          lines.push("\n## 重点备忘");
          for (const n of notes) lines.push(`- ${n}`);
        }
        if (headlines.length > 0) {
          lines.push("\n## 热点订阅速览");
          for (const h of headlines) {
            lines.push(style === "detailed" && h.link ? `- ${h.title} — ${h.link}` : `- ${h.title}`);
          }
        }
        const markdown = lines.join("\n");

        return {
          out: JSON.stringify({
            ok: true,
            kind,
            title: heading,
            style,
            openTaskCount: openTasks.length,
            doneTaskCount: doneTasks.length,
            headlineCount: headlines.length,
            composedSources,
            markdown,
          }),
          step: `编排了「${heading}」（${openTasks.length} 项待办 · ${headlines.length} 条资讯）`,
          data: {
            kind,
            title: heading,
            style,
            openTaskCount: openTasks.length,
            doneTaskCount: doneTasks.length,
            headlineCount: headlines.length,
            composedSources,
            markdown,
          },
        };
      },
    },
  ],
  promptHint(ctx) {
    const rssLinked = ctx.isPluginEnabled("rss-radar");
    return rssLinked
      ? "brief_compose_digest（晨晚报汇总编排：已联动 rss-radar，可一次汇总待办任务与热点订阅）"
      : "brief_compose_digest（晨晚报汇总编排：按晨报/晚报/周报结构整理任务与进展）";
  },
  healthCheck(ctx) {
    return {
      ok: true,
      state: "ready",
      message: ctx.isPluginEnabled("rss-radar") ? "已就绪（已联动 RSS 雷达）" : "已就绪",
    };
  },
});

export default manifest;
