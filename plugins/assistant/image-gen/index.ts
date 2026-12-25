import {
  defineAssistantPlugin,
  type AssistantMediaKind,
  type AssistantPluginContext,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../../packages/protocol/src/pluginSdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

const MAX_PROMPT_CHARS = 2000;
const DEFAULT_IMAGE_MODEL = "gpt-image-1";
const DEFAULT_IMAGE_SIZE = "1024x1024";
const IMAGE_REQUEST_TIMEOUT_MS = 45_000;

const STYLE_TEMPLATES: Readonly<Record<string, { cue: string; negative: string; size: string }>> = {
  illustration: {
    cue: "clean editorial digital illustration, crisp lineart, balanced warm lighting, high detail",
    negative: "blurry, watermark, signature, distorted anatomy, low resolution",
    size: "1024x1024",
  },
  photo: {
    cue: "natural candid photography, soft daylight, realistic textures, shallow depth of field, 35mm lens",
    negative: "plastic skin, oversaturated, watermark, text artifacts, extra limbs",
    size: "1024x1024",
  },
  sticker: {
    cue: "expressive die-cut sticker design, bold clean outline, centered cute subject, uncluttered backdrop, crisp colors",
    negative: "busy background, tiny subject, cropped edge, watermark, messy text",
    size: "1024x1024",
  },
  poster: {
    cue: "modern graphic poster layout, strong visual focal point, harmonious typography margin, clean color hierarchy",
    negative: "cluttered layout, unreadable garbled text, low contrast, watermark",
    size: "1024x1536",
  },
  minimal: {
    cue: "minimalist vector aesthetic, generous negative space, soft pastel accents, geometric clarity",
    negative: "visual noise, photorealistic clutter, grunge, watermark",
    size: "1024x1024",
  },
  pixel: {
    cue: "16-bit pixel art sprite, crisp pixel grid, cohesive limited color palette, charming retro charm",
    negative: "blurry anti-aliasing, mixed pixel sizes, watermark",
    size: "1024x1024",
  },
  clay: {
    cue: "soft 3D clay figurine render, matte handcrafted texture, gentle studio rim lighting, adorable proportions",
    negative: "harsh metallic glare, noisy background, watermark",
    size: "1024x1024",
  },
};

function trimBaseUrl(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
}

function resolveProvider(ctx: Pick<AssistantPluginContext, "getConfig">): "openai_compat" | "gemini" | "custom_http" {
  const raw = ctx.getConfig("provider");
  if (raw === "gemini" || raw === "custom_http") return raw;
  return "openai_compat";
}

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    .map((t) => t.trim().slice(0, 32))
    .slice(0, 12);
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^;,]+;base64,/i, "").replace(/\s+/g, "");
  return new Uint8Array(Buffer.from(clean, "base64"));
}

async function extractImageFromResponse(
  payload: Record<string, unknown>,
  ctx: AssistantPluginContext,
): Promise<{ bytes: Uint8Array; mimeType: string; revisedPrompt?: string }> {
  const dataArr = Array.isArray(payload.data) ? (payload.data as Array<Record<string, unknown>>) : null;
  const firstItem = dataArr?.[0] ?? payload;
  const revisedPrompt =
    typeof firstItem.revised_prompt === "string" ? firstItem.revised_prompt : undefined;

  const b64 =
    (typeof firstItem.b64_json === "string" && firstItem.b64_json) ||
    (typeof firstItem.imageBase64 === "string" && firstItem.imageBase64) ||
    (typeof firstItem.base64 === "string" && firstItem.base64) ||
    (typeof payload.b64_json === "string" && payload.b64_json) ||
    (typeof payload.imageBase64 === "string" && payload.imageBase64);

  if (b64) {
    const mimeType =
      (typeof firstItem.mime_type === "string" && firstItem.mime_type) ||
      (typeof firstItem.mimeType === "string" && firstItem.mimeType) ||
      (typeof payload.mimeType === "string" && payload.mimeType) ||
      "image/png";
    return { bytes: base64ToBytes(b64), mimeType, revisedPrompt };
  }

  // Gemini generateContent inlineData response shape
  const candidates = Array.isArray(payload.candidates)
    ? (payload.candidates as Array<Record<string, unknown>>)
    : [];
  for (const cand of candidates) {
    const content = cand.content as { parts?: Array<Record<string, unknown>> } | undefined;
    for (const part of content?.parts ?? []) {
      const inline = (part.inlineData ?? part.inline_data) as
        | { data?: string; mimeType?: string; mime_type?: string }
        | undefined;
      if (inline?.data) {
        return {
          bytes: base64ToBytes(inline.data),
          mimeType: inline.mimeType || inline.mime_type || "image/png",
          revisedPrompt,
        };
      }
    }
  }

  const imageUrl =
    (typeof firstItem.url === "string" && firstItem.url) ||
    (typeof payload.url === "string" && payload.url);
  if (imageUrl) {
    const downloaded = await ctx.fetchSafe(imageUrl, { method: "GET", timeoutMs: IMAGE_REQUEST_TIMEOUT_MS });
    if (!downloaded.ok) {
      throw new Error(`拉取生成图片失败（HTTP ${downloaded.status}）`);
    }
    const bytes = await downloaded.bytes();
    const mimeType = downloaded.contentType.split(";")[0]?.trim() || "image/png";
    return { bytes, mimeType, revisedPrompt };
  }

  throw new Error("生图服务返回结果中缺少图片数据（b64_json / inlineData / url）");
}

async function callImageEndpoint(
  ctx: AssistantPluginContext,
  opts: {
    mode: "generate" | "edit";
    prompt: string;
    size: string;
    model?: string;
    aspectRatio?: string;
    style?: string;
    referenceDataUri?: string;
  },
): Promise<{ bytes: Uint8Array; mimeType: string; revisedPrompt?: string; model: string; provider: string }> {
  const provider = resolveProvider(ctx);
  const baseUrl = trimBaseUrl(ctx.getConfig("baseUrl"));
  const apiKey = ctx.getSecret("apiKey")?.trim() ?? "";
  const model =
    (typeof opts.model === "string" && opts.model.trim()) ||
    (typeof ctx.getConfig("model") === "string" && String(ctx.getConfig("model")).trim()) ||
    DEFAULT_IMAGE_MODEL;

  if (!baseUrl || !apiKey) {
    throw new Error("NEEDS_CONFIG: 请先在插件中心填写「AI 生图」的服务地址与 API 密钥");
  }

  let endpoint = "";
  let headers: Record<string, string> = { "content-type": "application/json" };
  let body: Record<string, unknown> = {};

  if (provider === "gemini") {
    endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    headers["x-goog-api-key"] = apiKey;
    const parts: Array<Record<string, unknown>> = [{ text: opts.prompt }];
    if (opts.referenceDataUri) {
      const m = /^data:([^;,]+);base64,(.+)$/i.exec(opts.referenceDataUri);
      if (m) {
        parts.push({ inlineData: { mimeType: m[1], data: m[2] } });
      }
    }
    body = {
      contents: [{ role: "user", parts }],
      generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
    };
  } else if (provider === "custom_http") {
    endpoint = opts.mode === "edit" ? `${baseUrl}/edit` : baseUrl;
    headers.authorization = `Bearer ${apiKey}`;
    body = {
      model,
      mode: opts.mode,
      prompt: opts.prompt,
      size: opts.size,
      ...(opts.aspectRatio ? { aspectRatio: opts.aspectRatio } : {}),
      ...(opts.style ? { style: opts.style } : {}),
      ...(opts.referenceDataUri ? { image: opts.referenceDataUri } : {}),
    };
  } else {
    endpoint = opts.mode === "edit" ? `${baseUrl}/images/edits` : `${baseUrl}/images/generations`;
    headers.authorization = `Bearer ${apiKey}`;
    body = {
      model,
      prompt: opts.prompt,
      size: opts.size,
      response_format: "b64_json",
      ...(opts.aspectRatio ? { aspect_ratio: opts.aspectRatio } : {}),
      ...(opts.style ? { style: opts.style } : {}),
      ...(opts.referenceDataUri ? { image: opts.referenceDataUri } : {}),
    };
  }

  const res = await ctx.fetchSafe(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    timeoutMs: IMAGE_REQUEST_TIMEOUT_MS,
  });
  if (!res.ok) {
    const errBody = (await res.text()).slice(0, 200);
    throw new Error(`AI 生图请求失败（HTTP ${res.status}）：${errBody}`);
  }
  const parsed = await res.json<Record<string, unknown>>();
  const extracted = await extractImageFromResponse(parsed, ctx);
  return { ...extracted, model, provider };
}

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "image_generate",
      description:
        "根据文本描述生成图片并保存到媒体库，支持可选底图（referenceAssetId）、画面风格与尺寸；生成结果可直接内联展示或传给 video_generate / sticker_studio 联动复用。",
      input_schema: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "画面主体、构图、光线与风格描述" },
          model: { type: "string", description: "可选指定上游生图模型 ID（省略则使用插件默认模型）" },
          size: { type: "string", description: "输出分辨率（如 1024x1024、1024x1536、1536x1024）" },
          aspectRatio: { type: "string", description: "画幅比例（如 1:1、16:9、9:16、4:3）" },
          style: { type: "string", description: "可选视觉风格（illustration / photo / sticker / poster / minimal / pixel / clay）" },
          referenceAssetId: { type: "string", description: "可选参考图媒体资产 ID（med_...）" },
          kind: { type: "string", enum: ["image", "sticker"], description: "入库媒体类型（默认 image）" },
          label: { type: "string", description: "图片展示名称" },
          caption: { type: "string", description: "图片或表情包附带配文" },
          tags: { type: "array", items: { type: "string" }, description: "用于检索复用的标签" },
        },
        required: ["prompt"],
      },
      examples: ["画一张柔和樱花粉风格的白色小羊喝咖啡插画"],
      async execute(input, ctx) {
        const prompt = typeof input.prompt === "string" ? input.prompt.trim().slice(0, MAX_PROMPT_CHARS) : "";
        if (!prompt) throw new Error("需要提供生图描述 prompt");
        const size = typeof input.size === "string" && input.size.trim() ? input.size.trim() : DEFAULT_IMAGE_SIZE;
        const aspectRatio = typeof input.aspectRatio === "string" ? input.aspectRatio.trim() : undefined;
        const style = typeof input.style === "string" ? input.style.trim() : undefined;

        let referenceDataUri: string | undefined;
        const refId = typeof input.referenceAssetId === "string" ? input.referenceAssetId.trim() : "";
        if (refId) {
          const refAsset = await ctx.getMediaAsset(refId);
          if (!refAsset) {
            throw new Error(`未找到参考图资产：${refId}`);
          }
          referenceDataUri = `data:${refAsset.record.mimeType};base64,${bytesToBase64(refAsset.bytes)}`;
        }

        const result = await callImageEndpoint(ctx, {
          mode: "generate",
          prompt,
          size,
          model: typeof input.model === "string" ? input.model.trim() : undefined,
          aspectRatio,
          style,
          referenceDataUri,
        });

        const mediaKind: AssistantMediaKind = input.kind === "sticker" ? "sticker" : "image";
        const label =
          (typeof input.label === "string" && input.label.trim().slice(0, 80)) ||
          (mediaKind === "sticker" ? "AI 表情贴纸" : "AI 生成图片");
        const caption =
          typeof input.caption === "string" && input.caption.trim()
            ? input.caption.trim().slice(0, 120)
            : undefined;
        const tags = normalizeTags(input.tags);

        const asset = await ctx.saveMediaAsset({
          bytes: result.bytes,
          mimeType: result.mimeType,
          kind: mediaKind,
          label,
          caption,
          tags: tags.length > 0 ? tags : style ? [style] : ["generated"],
          metadata: {
            provider: result.provider,
            model: result.model,
            prompt,
            ...(result.revisedPrompt ? { revisedPrompt: result.revisedPrompt } : {}),
            ...(refId ? { referenceAssetId: refId } : {}),
          },
        });

        return {
          out: JSON.stringify({
            ok: true,
            assetId: asset.assetId,
            url: asset.url,
            kind: asset.kind,
            mimeType: asset.mimeType,
            bytes: asset.bytes,
            label: asset.label,
            ...(caption ? { caption } : {}),
            tags: asset.tags,
            model: result.model,
          }),
          step: mediaKind === "sticker" ? `生成了表情图「${label}」` : `生成了图片「${label}」`,
          data: {
            assetId: asset.assetId,
            url: asset.url,
            mimeType: asset.mimeType,
            bytes: asset.bytes,
            model: result.model,
            provider: result.provider,
          },
          media: [asset],
          images: [{ mime: asset.mimeType, data: bytesToBase64(result.bytes) }],
        };
      },
    },
    {
      name: "image_edit",
      description:
        "基于已有媒体资产（assetId）或公开图片 URL 执行图生图改图、换背景或重绘风格，结果自动保存到媒体库。",
      input_schema: {
        type: "object",
        properties: {
          assetId: { type: "string", description: "媒体库中已有的源图资产 ID（med_...）" },
          imageUrl: { type: "string", description: "公开 HTTP/HTTPS 源图地址（与 assetId 二选一）" },
          prompt: { type: "string", description: "改图或重绘指令" },
          model: { type: "string", description: "可选指定上游改图模型 ID（省略则使用插件默认模型）" },
          size: { type: "string", description: "输出分辨率（默认 1024x1024）" },
          style: { type: "string", description: "可选目标风格" },
          label: { type: "string", description: "改图结果名称" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["prompt"],
      },
      async execute(input, ctx) {
        const prompt = typeof input.prompt === "string" ? input.prompt.trim().slice(0, MAX_PROMPT_CHARS) : "";
        if (!prompt) throw new Error("需要提供改图指令 prompt");

        const assetId = typeof input.assetId === "string" ? input.assetId.trim() : "";
        const imageUrl = typeof input.imageUrl === "string" ? input.imageUrl.trim() : "";
        if (!assetId && !imageUrl) {
          throw new Error("请提供源图 assetId 或公开 imageUrl");
        }

        let sourceBytes: Uint8Array;
        let sourceMime = "image/png";
        if (assetId) {
          const found = await ctx.getMediaAsset(assetId);
          if (!found) throw new Error(`未找到源图资产：${assetId}`);
          sourceBytes = found.bytes;
          sourceMime = found.record.mimeType;
        } else {
          const res = await ctx.fetchSafe(imageUrl, { method: "GET", timeoutMs: IMAGE_REQUEST_TIMEOUT_MS });
          if (!res.ok) throw new Error(`下载源图失败（HTTP ${res.status}）`);
          sourceBytes = await res.bytes();
          sourceMime = res.contentType.split(";")[0]?.trim() || "image/png";
        }

        const size = typeof input.size === "string" && input.size.trim() ? input.size.trim() : DEFAULT_IMAGE_SIZE;
        const style = typeof input.style === "string" ? input.style.trim() : undefined;
        const referenceDataUri = `data:${sourceMime};base64,${bytesToBase64(sourceBytes)}`;

        const result = await callImageEndpoint(ctx, {
          mode: "edit",
          prompt,
          size,
          model: typeof input.model === "string" ? input.model.trim() : undefined,
          style,
          referenceDataUri,
        });

        const label =
          (typeof input.label === "string" && input.label.trim().slice(0, 80)) || "AI 改图结果";
        const tags = normalizeTags(input.tags);
        const asset = await ctx.saveMediaAsset({
          bytes: result.bytes,
          mimeType: result.mimeType,
          kind: "image",
          label,
          tags: tags.length > 0 ? tags : ["edited"],
          metadata: {
            provider: result.provider,
            model: result.model,
            prompt,
            ...(assetId ? { sourceAssetId: assetId } : {}),
          },
        });

        return {
          out: JSON.stringify({
            ok: true,
            assetId: asset.assetId,
            sourceAssetId: assetId || undefined,
            url: asset.url,
            mimeType: asset.mimeType,
            bytes: asset.bytes,
            label: asset.label,
          }),
          step: `完成了改图「${label}」`,
          data: {
            assetId: asset.assetId,
            sourceAssetId: assetId || undefined,
            url: asset.url,
            mimeType: asset.mimeType,
            model: result.model,
            provider: result.provider,
          },
          media: [asset],
          images: [{ mime: asset.mimeType, data: bytesToBase64(result.bytes) }],
        };
      },
    },
    {
      name: "image_prompt_refine",
      description:
        "将简短中文创意扩写为结构化高质感视觉提示词、负向提示词与推荐尺寸（离线零密钥即可执行）。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          idea: { type: "string", description: "原始画面想法" },
          style: {
            type: "string",
            enum: ["illustration", "photo", "sticker", "poster", "minimal", "pixel", "clay"],
            description: "目标视觉风格",
          },
          aspectRatio: { type: "string", description: "期望比例（如 1:1、16:9、9:16）" },
          mood: { type: "string", description: "氛围关键词（如 温暖、治愈、赛博、极简）" },
        },
        required: ["idea"],
      },
      async execute(input) {
        const idea = typeof input.idea === "string" ? input.idea.trim().slice(0, 600) : "";
        if (!idea) throw new Error("需要提供原始画面想法 idea");
        const styleKey =
          typeof input.style === "string" && input.style in STYLE_TEMPLATES
            ? input.style
            : "illustration";
        const tpl = STYLE_TEMPLATES[styleKey]!;
        const mood = typeof input.mood === "string" && input.mood.trim() ? input.mood.trim() : "warm cohesive mood";
        const aspectRatio = typeof input.aspectRatio === "string" && input.aspectRatio.trim() ? input.aspectRatio.trim() : "1:1";
        const recommendedSize =
          aspectRatio === "16:9"
            ? "1536x1024"
            : aspectRatio === "9:16"
              ? "1024x1536"
              : tpl.size;

        const refinedPrompt = `${idea}, ${tpl.cue}, ${mood}, aspect ratio ${aspectRatio}`;
        return {
          out: JSON.stringify({
            ok: true,
            style: styleKey,
            aspectRatio,
            recommendedSize,
            refinedPrompt,
            negativePrompt: tpl.negative,
          }),
          step: "润色了生图提示词",
          data: {
            style: styleKey,
            aspectRatio,
            recommendedSize,
            refinedPrompt,
            negativePrompt: tpl.negative,
          },
        };
      },
    },
  ],
  promptHint(ctx) {
    const ready = Boolean(trimBaseUrl(ctx.getConfig("baseUrl")) && ctx.getSecret("apiKey"));
    return ready
      ? "image_generate / image_edit / image_prompt_refine（AI 生图已就绪：生成结果会自动入库并返回 assetId，可直接供 video_generate 与 sticker_studio 联动复用）"
      : "image_prompt_refine（AI 生图尚未填写 API 密钥，可先用 image_prompt_refine 润色提示词并提醒主人在插件中心补充参数）";
  },
  healthCheck(ctx) {
    const baseUrl = trimBaseUrl(ctx.getConfig("baseUrl"));
    const apiKey = ctx.getSecret("apiKey")?.trim() ?? "";
    if (!baseUrl || !apiKey) {
      return {
        ok: false,
        state: "needs_config",
        message: "待填写服务地址与 API 密钥",
      };
    }
    return {
      ok: true,
      state: "ready",
      message: `已就绪（${resolveProvider(ctx)} · ${(ctx.getConfig("model") as string) || DEFAULT_IMAGE_MODEL}）`,
    };
  },
});

export default manifest;
