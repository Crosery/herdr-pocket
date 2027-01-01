import {
  defineAssistantPlugin,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../../packages/protocol/src/public/plugin-sdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

const PLACEHOLDER_RE = /\{\{[^}]+\}\}|\{[a-zA-Z0-9_.-]+\}|%[sdif]|`[^`\n]+`/g;
const NUMBER_RE = /\b\d+(?:[.,]\d+)?%?\b/g;

function extractTokens(text: string, re: RegExp): string[] {
  const found = new Set<string>();
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    found.add(m[0]);
  }
  return [...found];
}

function normalizeGlossary(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const src = k.trim();
    const dst = typeof v === "string" ? v.trim() : "";
    if (src && dst) out[src] = dst;
  }
  return out;
}

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "translate_prepare_brief",
      description:
        "分析待翻译文本的占位符、代码块、数字与锁定术语表，输出结构化翻译规范，保证专业术语与变量零损坏。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          text: { type: "string", description: "原文内容" },
          sourceLang: { type: "string", description: "源语言（可选，默认自动识别）" },
          targetLang: { type: "string", description: "目标语言（如 zh-CN、en-US、ja-JP）" },
          tone: { type: "string", enum: ["natural", "formal", "technical", "casual"] },
          domain: { type: "string", description: "领域语境（如 软件文档、产品文案、合同条款）" },
          glossary: { type: "object", description: "锁定术语映射对象：{ 原词: 译词 }" },
        },
        required: ["text", "targetLang"],
      },
      async execute(input, ctx) {
        const text = typeof input.text === "string" ? input.text.trim() : "";
        const targetLang = typeof input.targetLang === "string" ? input.targetLang.trim() : "";
        if (!text || !targetLang) throw new Error("需要提供原文 text 与目标语言 targetLang");
        const sourceLang = typeof input.sourceLang === "string" && input.sourceLang.trim() ? input.sourceLang.trim() : "auto";
        const tone =
          input.tone === "natural" || input.tone === "formal" || input.tone === "technical" || input.tone === "casual"
            ? input.tone
            : ((ctx.getConfig("defaultTone") as string) || "natural");
        const domain = typeof input.domain === "string" && input.domain.trim() ? input.domain.trim() : "general";
        const glossary = normalizeGlossary(input.glossary);

        const protectedTokens = extractTokens(text, PLACEHOLDER_RE);
        const matchedTerms = Object.entries(glossary)
          .filter(([src]) => text.toLowerCase().includes(src.toLowerCase()))
          .map(([source, target]) => ({ source, target }));

        return {
          out: JSON.stringify({
            ok: true,
            sourceLang,
            targetLang,
            tone,
            domain,
            charCount: text.length,
            protectedTokens,
            matchedTerms,
          }),
          step: `生成了 ${targetLang} 翻译规范（锁定 ${matchedTerms.length} 条术语）`,
          data: { sourceLang, targetLang, tone, domain, protectedTokens, matchedTerms },
        };
      },
    },
    {
      name: "translate_glossary_check",
      description:
        "校对译文与原文的术语表遵循情况、代码/变量占位符完整性及关键数字一致性，列出缺失或偏差项。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          sourceText: { type: "string", description: "原文" },
          translatedText: { type: "string", description: "译文" },
          glossary: { type: "object", description: "术语表 { 原词: 期望译词 }" },
        },
        required: ["sourceText", "translatedText"],
      },
      async execute(input) {
        const sourceText = typeof input.sourceText === "string" ? input.sourceText : "";
        const translatedText = typeof input.translatedText === "string" ? input.translatedText : "";
        if (!sourceText.trim() || !translatedText.trim()) {
          throw new Error("需要提供 sourceText 与 translatedText");
        }
        const glossary = normalizeGlossary(input.glossary);
        const issues: Array<{ kind: string; expected: string; detail: string }> = [];

        for (const [src, dst] of Object.entries(glossary)) {
          if (sourceText.toLowerCase().includes(src.toLowerCase()) && !translatedText.includes(dst)) {
            issues.push({
              kind: "glossary_mismatch",
              expected: dst,
              detail: `原文包含术语「${src}」，译文缺少约定译法「${dst}」`,
            });
          }
        }
        for (const token of extractTokens(sourceText, PLACEHOLDER_RE)) {
          if (!translatedText.includes(token)) {
            issues.push({
              kind: "placeholder_missing",
              expected: token,
              detail: `译文遗漏或改动了占位符/行内代码 ${token}`,
            });
          }
        }
        for (const num of extractTokens(sourceText, NUMBER_RE)) {
          if (!translatedText.includes(num)) {
            issues.push({
              kind: "number_mismatch",
              expected: num,
              detail: `原文关键数字 ${num} 未在译文中出现`,
            });
          }
        }

        return {
          out: JSON.stringify({ ok: issues.length === 0, issueCount: issues.length, issues }),
          step: issues.length === 0 ? "术语与占位符校验全部通过" : `检出 ${issues.length} 处翻译不一致`,
          data: { ok: issues.length === 0, issueCount: issues.length, issues },
        };
      },
    },
  ],
  promptHint() {
    return "translate_prepare_brief / translate_glossary_check（精准翻译：翻译前锁定术语与占位符，翻译后核验一致性）";
  },
  healthCheck() {
    return { ok: true, state: "ready", message: "术语与占位符校验器已就绪" };
  },
});

export default manifest;
