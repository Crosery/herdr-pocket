import {
  defineAssistantPlugin,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../../packages/protocol/src/public/plugin-sdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

const DEFAULT_MAX_BULLETS = 8;
const MAX_DOC_CHARS = 80_000;
const APPROX_WORDS_PER_MINUTE = 300;

interface OutlineSection {
  heading: string;
  level: number;
  bullets: string[];
}

function extractOutline(content: string, maxBullets: number): {
  sections: OutlineSection[];
  highlights: string[];
  charCount: number;
  estimatedMinutes: number;
} {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const sections: OutlineSection[] = [];
  let current: OutlineSection = { heading: "总览", level: 1, bullets: [] };
  const highlights: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      if (current.bullets.length > 0 || current.heading !== "总览") {
        sections.push(current);
      }
      current = {
        heading: headingMatch[2]!.trim().slice(0, 120),
        level: headingMatch[1]!.length,
        bullets: [],
      };
      continue;
    }
    const bulletMatch = /^(?:[-*•]|\d+[.)、])\s+(.+)$/.exec(line);
    if (bulletMatch) {
      const point = bulletMatch[1]!.trim().slice(0, 200);
      if (current.bullets.length < maxBullets) current.bullets.push(point);
      if (highlights.length < maxBullets) highlights.push(point);
      continue;
    }
    if (current.bullets.length < 3 && line.length >= 10) {
      const sentence = line.split(/[。！？.!?]/)[0]?.trim() || line;
      const clipped = sentence.slice(0, 180);
      if (clipped) {
        current.bullets.push(clipped);
        if (highlights.length < maxBullets) highlights.push(clipped);
      }
    }
  }
  if (current.bullets.length > 0 || sections.length === 0) {
    sections.push(current);
  }
  const charCount = content.trim().length;
  const estimatedMinutes = Math.max(1, Math.ceil(charCount / APPROX_WORDS_PER_MINUTE));
  return { sections, highlights: highlights.slice(0, maxBullets), charCount, estimatedMinutes };
}

interface ActionItem {
  text: string;
  owner?: string;
  due?: string;
  priority: "high" | "normal";
}

function extractActionItems(content: string, defaultOwner?: string): ActionItem[] {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const out: ActionItem[] = [];
  const seen = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const isExplicitTodo =
      /^(?:[-*•]\s*)?\[\s\]\s*/.test(line) ||
      /^(?:TODO|ACTION|待办|行动项|下一步|需要|请)\s*[:：]?/i.test(line) ||
      /(?:负责|跟进|提交|上线|修复|核对|确认|截止|之前完成)/.test(line);
    if (!isExplicitTodo) continue;

    const cleaned = line
      .replace(/^(?:[-*•]|\d+[.)、])\s*/, "")
      .replace(/^\[\s\]\s*/, "")
      .replace(/^(?:TODO|ACTION|待办|行动项)\s*[:：]\s*/i, "")
      .trim()
      .slice(0, 220);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);

    const ownerMatch = /@([\w\u4e00-\u9fff-]{1,24})|(?:负责人?|由)\s*[:：]?\s*([\u4e00-\u9fffA-Za-z0-9_-]{1,20})/.exec(cleaned);
    const dueMatch = /(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}月\d{1,2}日|今天|明天|本周[一二三四五六日末]?|周五前?)/.exec(cleaned);
    const high = /紧急|优先|P0|P1|立刻|马上|必须|阻塞|blocker|urgent/i.test(cleaned);

    out.push({
      text: cleaned,
      ...(ownerMatch?.[1] || ownerMatch?.[2] || defaultOwner
        ? { owner: ownerMatch?.[1] || ownerMatch?.[2] || defaultOwner }
        : {}),
      ...(dueMatch?.[1] ? { due: dueMatch[1] } : {}),
      priority: high ? "high" : "normal",
    });
    if (out.length >= 30) break;
  }

  return out;
}

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "doc_outline_digest",
      description: "解析长文或 Markdown 文档的层级大纲、核心要点列表与预计阅读时长。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          content: { type: "string", description: "待精读的文章或文档全文" },
          title: { type: "string", description: "可选文档标题" },
          maxBullets: { type: "number", description: "最多提炼的要点条数（默认 8）" },
        },
        required: ["content"],
      },
      async execute(input, ctx) {
        const content = typeof input.content === "string" ? input.content.slice(0, MAX_DOC_CHARS) : "";
        if (!content.trim()) throw new Error("需要提供文档正文 content");
        const cfgMax = Number(ctx.getConfig("maxBulletCount"));
        const maxBullets =
          typeof input.maxBullets === "number" && Number.isFinite(input.maxBullets)
            ? Math.max(1, Math.min(24, Math.round(input.maxBullets)))
            : Number.isFinite(cfgMax) && cfgMax > 0
              ? Math.max(1, Math.min(24, Math.round(cfgMax)))
              : DEFAULT_MAX_BULLETS;

        const digest = extractOutline(content, maxBullets);
        const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : digest.sections[0]?.heading || "文档精读";
        return {
          out: JSON.stringify({ ok: true, title, ...digest }),
          step: `提炼了「${title}」大纲（${digest.sections.length} 节 · ${digest.highlights.length} 条要点）`,
          data: { title, ...digest },
        };
      },
    },
    {
      name: "doc_action_items",
      description: "从会议纪要、需求文档或长对话中抽取可执行的行动项、负责人、截止时间与优先级。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          content: { type: "string", description: "会议纪要或文档正文" },
          defaultOwner: { type: "string", description: "未标明负责人时的默认归属人" },
        },
        required: ["content"],
      },
      async execute(input) {
        const content = typeof input.content === "string" ? input.content.slice(0, MAX_DOC_CHARS) : "";
        if (!content.trim()) throw new Error("需要提供正文 content");
        const defaultOwner =
          typeof input.defaultOwner === "string" && input.defaultOwner.trim()
            ? input.defaultOwner.trim()
            : undefined;
        const items = extractActionItems(content, defaultOwner);
        return {
          out: JSON.stringify({ ok: true, count: items.length, items }),
          step: `抽取了 ${items.length} 条行动项`,
          data: { count: items.length, items },
        };
      },
    },
  ],
  promptHint() {
    return "doc_outline_digest / doc_action_items（长文精读：结构化提炼长文大纲与会议行动项）";
  },
  healthCheck() {
    return { ok: true, state: "ready", message: "本地精读解析器已就绪" };
  },
});

export default manifest;
