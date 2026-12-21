import {
  defineAssistantPlugin,
  type AssistantMediaAssetRecord,
  type AssistantPluginContext,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../../packages/protocol/src/pluginSdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

const STICKER_CANVAS_PX = 256;
const MIN_PACK_COUNT = 4;
const MAX_PACK_COUNT = 6;
const DEFAULT_PACK_EMOTIONS = ["开心", "加油", "收到", "摸鱼", "点赞"] as const;

const PACK_STYLE_PROMPTS: Readonly<Record<string, string>> = {
  mascot: "adorable fluffy white lamb mascot with a soft pink scarf, rounded kawaii proportions",
  chibi: "cute chibi anime character with expressive oversized eyes and lively pose",
  flat: "clean modern flat vector sticker illustration, crisp bold contours, pastel accents",
  clay: "soft handcrafted 3D clay figurine sticker with gentle studio rim light",
  pixel: "charming 16-bit retro pixel art sticker with sharp pixel outline",
};

const PACK_STYLE_PALETTE: Readonly<Record<string, { bg: string; stroke: string; cheek: string; badge: string }>> = {
  mascot: { bg: "#FFF5F8", stroke: "#E11D6D", cheek: "#FDA4AF", badge: "#FCE7F3" },
  chibi: { bg: "#F5F3FF", stroke: "#7C3AED", cheek: "#F9A8D4", badge: "#EDE9FE" },
  flat: { bg: "#F0FDF4", stroke: "#059669", cheek: "#FBCFE8", badge: "#DCFCE7" },
  clay: { bg: "#FFFBEB", stroke: "#D97706", cheek: "#FDBA74", badge: "#FEF3C7" },
  pixel: { bg: "#EFF6FF", stroke: "#2563EB", cheek: "#93C5FD", badge: "#DBEAFE" },
};

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function resolveExpressionSvg(emotion: string): { eyes: string; mouth: string; accent: string } {
  const lower = emotion.toLowerCase();
  if (/加油|冲|必胜|cheer|fight|fire/.test(lower)) {
    return {
      eyes: `<path d="M90 112 L106 104 L90 96" fill="none" stroke="#1F2937" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><path d="M166 112 L150 104 L166 96" fill="none" stroke="#1F2937" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>`,
      mouth: `<path d="M112 130 Q128 148 144 130 Z" fill="#FB7185" stroke="#1F2937" stroke-width="4" stroke-linejoin="round"/>`,
      accent: `<polygon points="196,52 202,66 218,68 206,78 209,94 196,86 183,94 186,78 174,68 190,66" fill="#FBBF24" stroke="#B45309" stroke-width="2.5"/>`,
    };
  }
  if (/委屈|哭|难过|sad|cry/.test(lower)) {
    return {
      eyes: `<circle cx="98" cy="108" r="7" fill="#1F2937"/><circle cx="158" cy="108" r="7" fill="#1F2937"/><path d="M90 120 Q86 132 92 136" fill="none" stroke="#38BDF8" stroke-width="4" stroke-linecap="round"/><path d="M166 120 Q170 132 164 136" fill="none" stroke="#38BDF8" stroke-width="4" stroke-linecap="round"/>`,
      mouth: `<path d="M114 140 Q128 128 142 140" fill="none" stroke="#1F2937" stroke-width="4.5" stroke-linecap="round"/>`,
      accent: `<circle cx="54" cy="70" r="8" fill="#BAE6FD"/>`,
    };
  }
  if (/震惊|惊|wow|shock|what/.test(lower)) {
    return {
      eyes: `<circle cx="98" cy="106" r="10" fill="#FFFFFF" stroke="#1F2937" stroke-width="4"/><circle cx="98" cy="106" r="4" fill="#1F2937"/><circle cx="158" cy="106" r="10" fill="#FFFFFF" stroke="#1F2937" stroke-width="4"/><circle cx="158" cy="106" r="4" fill="#1F2937"/>`,
      mouth: `<ellipse cx="128" cy="136" rx="10" ry="13" fill="#FB7185" stroke="#1F2937" stroke-width="4"/>`,
      accent: `<path d="M196 48 L196 72 M196 82 L196 86" stroke="#E11D48" stroke-width="6" stroke-linecap="round"/>`,
    };
  }
  if (/摸鱼|困|睡|chill|sleep|relax/.test(lower)) {
    return {
      eyes: `<path d="M88 108 Q98 116 108 108" fill="none" stroke="#1F2937" stroke-width="4.5" stroke-linecap="round"/><path d="M148 108 Q158 116 168 108" fill="none" stroke="#1F2937" stroke-width="4.5" stroke-linecap="round"/>`,
      mouth: `<path d="M118 134 Q128 141 138 134" fill="none" stroke="#1F2937" stroke-width="4" stroke-linecap="round"/>`,
      accent: `<text x="184" y="68" font-family="sans-serif" font-weight="700" font-size="20" fill="#6366F1">Zzz</text>`,
    };
  }
  // Happy / OK / Like / default cheerful expression
  return {
    eyes: `<path d="M88 108 Q98 96 108 108" fill="none" stroke="#1F2937" stroke-width="5" stroke-linecap="round"/><path d="M148 108 Q158 96 168 108" fill="none" stroke="#1F2937" stroke-width="5" stroke-linecap="round"/>`,
    mouth: `<path d="M114 130 Q128 145 142 130" fill="none" stroke="#1F2937" stroke-width="4.5" stroke-linecap="round"/>`,
    accent: `<circle cx="196" cy="64" r="9" fill="#F472B6" opacity="0.85"/><circle cx="212" cy="82" r="5" fill="#FBBF24"/>`,
  };
}

function buildLocalFallbackStickerSvg(opts: {
  emotion: string;
  caption: string;
  packStyle: string;
}): string {
  const palette = PACK_STYLE_PALETTE[opts.packStyle] ?? PACK_STYLE_PALETTE.mascot!;
  const expr = resolveExpressionSvg(opts.emotion);
  const safeCaption = escapeXml(opts.caption.slice(0, 16));
  const safeEmotion = escapeXml(opts.emotion.slice(0, 16));

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${STICKER_CANVAS_PX}" height="${STICKER_CANVAS_PX}" viewBox="0 0 256 256" role="img" aria-label="${safeEmotion}">`,
    `<rect x="10" y="10" width="236" height="236" rx="44" fill="${palette.bg}" stroke="${palette.stroke}" stroke-width="5"/>`,
    // Cute fluffy cloud/lamb head silhouette
    `<g fill="#FFFFFF" stroke="#1F2937" stroke-width="4.5" stroke-linejoin="round">`,
    `<circle cx="96" cy="64" r="24"/><circle cx="128" cy="56" r="26"/><circle cx="160" cy="64" r="24"/>`,
    `<ellipse cx="66" cy="108" rx="18" ry="12" transform="rotate(-18 66 108)"/>`,
    `<ellipse cx="190" cy="108" rx="18" ry="12" transform="rotate(18 190 108)"/>`,
    `<rect x="72" y="66" width="112" height="102" rx="48"/>`,
    `</g>`,
    // Rosy cheeks
    `<ellipse cx="86" cy="124" rx="11" ry="6" fill="${palette.cheek}" opacity="0.75"/>`,
    `<ellipse cx="170" cy="124" rx="11" ry="6" fill="${palette.cheek}" opacity="0.75"/>`,
    // Expression features
    expr.eyes,
    expr.mouth,
    expr.accent,
    // Rounded caption pill
    `<rect x="34" y="184" width="188" height="44" rx="22" fill="${palette.badge}" stroke="${palette.stroke}" stroke-width="3"/>`,
    `<text x="128" y="213" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="22" font-weight="700" fill="#1F2937">${safeCaption || safeEmotion}</text>`,
    `</svg>`,
  ].join("");
}

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    .map((t) => t.trim().slice(0, 32));
}

async function createSingleSticker(
  ctx: AssistantPluginContext,
  opts: {
    emotion: string;
    caption: string;
    characterStyle: string;
    packStyle: string;
    referenceAssetId?: string;
    extraTags: string[];
    preferLocalSvg?: boolean;
  },
): Promise<{
  asset: AssistantMediaAssetRecord;
  backend: "image-gen" | "local-svg-fallback";
  fallbackReason?: string;
}> {
  const tags = Array.from(
    new Set([opts.emotion, opts.packStyle, ...(opts.caption ? [opts.caption] : []), ...opts.extraTags]),
  ).slice(0, 12);
  const label = opts.caption ? `${opts.emotion} · ${opts.caption}` : `${opts.emotion}表情`;

  const styleCue = PACK_STYLE_PROMPTS[opts.packStyle] ?? PACK_STYLE_PROMPTS.mascot!;
  const composedPrompt = [
    `Expressive chat sticker, ${styleCue}`,
    opts.characterStyle ? `character traits: ${opts.characterStyle}` : "",
    `emotion/pose: ${opts.emotion}`,
    opts.caption ? `short playful caption banner reading "${opts.caption}"` : "",
    "thick clean die-cut white sticker border, centered composition, uncluttered soft pastel backdrop",
  ]
    .filter(Boolean)
    .join(", ");

  let fallbackReason: string | undefined;
  if (!opts.preferLocalSvg && ctx.isPluginEnabled("image-gen")) {
    try {
      const res = await ctx.invokePluginTool("image_generate", {
        prompt: composedPrompt,
        style: "sticker",
        kind: "sticker",
        label,
        caption: opts.caption || opts.emotion,
        tags,
        ...(opts.referenceAssetId ? { referenceAssetId: opts.referenceAssetId } : {}),
      });
      const generatedAsset = res.media?.[0];
      if (generatedAsset) {
        return { asset: generatedAsset, backend: "image-gen" };
      }
      fallbackReason = "image_generate 未返回媒体资产，已回退本地矢量表情";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/NEEDS_CONFIG|尚未填写|未启用/.test(msg)) {
        fallbackReason = "AI 生图尚未填写服务参数，已诚实回退本地矢量表情兜底";
      } else {
        throw err;
      }
    }
  } else if (!opts.preferLocalSvg) {
    fallbackReason = "AI 生图插件未启用，已生成本地矢量表情兜底（启用并配置 AI 生图后自动切换真生图）";
  }

  const svg = buildLocalFallbackStickerSvg({
    emotion: opts.emotion,
    caption: opts.caption || opts.emotion,
    packStyle: opts.packStyle,
  });
  const asset = await ctx.saveMediaAsset({
    bytes: svg,
    encoding: "utf8",
    mimeType: "image/svg+xml",
    kind: "sticker",
    label,
    caption: opts.caption || opts.emotion,
    tags,
    width: STICKER_CANVAS_PX,
    height: STICKER_CANVAS_PX,
    metadata: {
      backend: "local-svg-fallback",
      emotion: opts.emotion,
      packStyle: opts.packStyle,
    },
  });
  return {
    asset,
    backend: "local-svg-fallback",
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "sticker_create",
      description:
        "制作单枚聊天表情包并存入个人表情库：若已启用且填好 AI 生图（image-gen），自动经跨插件调用真生图；未填密钥时生成清爽本地矢量表情并诚实标注。",
      input_schema: {
        type: "object",
        properties: {
          emotion: { type: "string", description: "表情情绪或动作（如 开心、加油、收到、摸鱼、点赞、委屈）" },
          caption: { type: "string", description: "表情配文（如 收到啦！、冲呀！）" },
          characterStyle: { type: "string", description: "角色外观设定" },
          packStyle: {
            type: "string",
            enum: ["chibi", "flat", "clay", "pixel", "mascot"],
            description: "表情包画风（默认 mascot）",
          },
          referenceAssetId: { type: "string", description: "可选参考角色资产 ID" },
          tags: { type: "array", items: { type: "string" } },
          preferLocalSvg: { type: "boolean", description: "强制使用零成本本地矢量表情" },
        },
        required: ["emotion"],
      },
      async execute(input, ctx) {
        const emotion = typeof input.emotion === "string" ? input.emotion.trim().slice(0, 48) : "";
        if (!emotion) throw new Error("需要提供表情情绪 emotion");
        const caption =
          typeof input.caption === "string" && input.caption.trim()
            ? input.caption.trim().slice(0, 32)
            : emotion;
        const packStyle =
          typeof input.packStyle === "string" && input.packStyle in PACK_STYLE_PROMPTS
            ? input.packStyle
            : (typeof ctx.getConfig("defaultPackStyle") === "string"
                ? String(ctx.getConfig("defaultPackStyle"))
                : "mascot");
        const characterStyle =
          (typeof input.characterStyle === "string" && input.characterStyle.trim()) ||
          (typeof ctx.getConfig("defaultCharacter") === "string" ? String(ctx.getConfig("defaultCharacter")).trim() : "");
        const referenceAssetId =
          typeof input.referenceAssetId === "string" && input.referenceAssetId.trim()
            ? input.referenceAssetId.trim()
            : undefined;
        const extraTags = normalizeTags(input.tags);

        const created = await createSingleSticker(ctx, {
          emotion,
          caption,
          characterStyle,
          packStyle,
          referenceAssetId,
          extraTags,
          preferLocalSvg: input.preferLocalSvg === true,
        });

        return {
          out: JSON.stringify({
            ok: true,
            assetId: created.asset.assetId,
            url: created.asset.url,
            kind: created.asset.kind,
            mimeType: created.asset.mimeType,
            caption: created.asset.caption,
            tags: created.asset.tags,
            backend: created.backend,
            ...(created.fallbackReason ? { fallbackReason: created.fallbackReason } : {}),
          }),
          step:
            created.backend === "image-gen"
              ? `联动 AI 生图制作了「${emotion}」表情`
              : `制作了本地矢量「${emotion}」表情`,
          data: {
            assetId: created.asset.assetId,
            url: created.asset.url,
            backend: created.backend,
            emotion,
            caption,
            ...(created.fallbackReason ? { fallbackReason: created.fallbackReason } : {}),
          },
          media: [created.asset],
        };
      },
    },
    {
      name: "sticker_pack_create",
      description:
        "生成 4–6 枚统一角色与画风的成套表情包，全部自动入库个人表情库方便后续秒查复用。",
      input_schema: {
        type: "object",
        properties: {
          theme: { type: "string", description: "套图主题名称（如 日常打工人、可爱小羊）" },
          characterStyle: { type: "string", description: "统一角色特征描述" },
          packStyle: {
            type: "string",
            enum: ["chibi", "flat", "clay", "pixel", "mascot"],
          },
          emotions: {
            type: "array",
            items: { type: "string" },
            description: "4–6 个表情列表（省略时使用默认 5 枚常用表情）",
          },
          preferLocalSvg: { type: "boolean" },
        },
        required: ["theme"],
      },
      async execute(input, ctx) {
        const theme = typeof input.theme === "string" ? input.theme.trim().slice(0, 64) : "";
        if (!theme) throw new Error("需要提供套图主题 theme");
        const packStyle =
          typeof input.packStyle === "string" && input.packStyle in PACK_STYLE_PROMPTS
            ? input.packStyle
            : (typeof ctx.getConfig("defaultPackStyle") === "string"
                ? String(ctx.getConfig("defaultPackStyle"))
                : "mascot");
        const characterStyle =
          (typeof input.characterStyle === "string" && input.characterStyle.trim()) ||
          (typeof ctx.getConfig("defaultCharacter") === "string" ? String(ctx.getConfig("defaultCharacter")).trim() : "");

        const rawEmotions = Array.isArray(input.emotions)
          ? input.emotions.filter((e): e is string => typeof e === "string" && e.trim().length > 0).map((e) => e.trim())
          : [...DEFAULT_PACK_EMOTIONS];
        const emotions = rawEmotions.slice(0, MAX_PACK_COUNT);
        while (emotions.length < MIN_PACK_COUNT) {
          const nextDefault = DEFAULT_PACK_EMOTIONS[emotions.length % DEFAULT_PACK_EMOTIONS.length]!;
          emotions.push(nextDefault);
        }

        const assets: AssistantMediaAssetRecord[] = [];
        let firstBackend: "image-gen" | "local-svg-fallback" = "local-svg-fallback";
        let fallbackReason: string | undefined;
        let anchorAssetId: string | undefined;

        for (const emotion of emotions) {
          const created = await createSingleSticker(ctx, {
            emotion,
            caption: emotion,
            characterStyle: characterStyle || theme,
            packStyle,
            referenceAssetId: anchorAssetId,
            extraTags: [theme, "pack"],
            preferLocalSvg: input.preferLocalSvg === true,
          });
          assets.push(created.asset);
          if (assets.length === 1) {
            firstBackend = created.backend;
            fallbackReason = created.fallbackReason;
            if (created.backend === "image-gen") {
              anchorAssetId = created.asset.assetId;
            }
          }
        }

        return {
          out: JSON.stringify({
            ok: true,
            theme,
            packStyle,
            count: assets.length,
            backend: firstBackend,
            ...(fallbackReason ? { fallbackReason } : {}),
            stickers: assets.map((a) => ({
              assetId: a.assetId,
              url: a.url,
              caption: a.caption,
              tags: a.tags,
            })),
          }),
          step: `制作了「${theme}」套图（${assets.length} 枚表情）`,
          data: {
            theme,
            packStyle,
            count: assets.length,
            backend: firstBackend,
            assetIds: assets.map((a) => a.assetId),
          },
          media: assets,
        };
      },
    },
    {
      name: "sticker_search_library",
      description: "零成本秒查个人表情包库，按情绪、配文或标签检索已有表情资产供直接复用或转发。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          query: { type: "string", description: "按配文、名称或情绪关键词搜索" },
          tag: { type: "string", description: "按精确标签过滤" },
          limit: { type: "number", description: "返回条数上限（默认 12，最大 50）" },
        },
      },
      async execute(input, ctx) {
        const query = typeof input.query === "string" ? input.query.trim() : undefined;
        const tag = typeof input.tag === "string" ? input.tag.trim() : undefined;
        const limit =
          typeof input.limit === "number" && Number.isFinite(input.limit)
            ? Math.max(1, Math.min(50, Math.round(input.limit)))
            : 12;
        const found = await ctx.listMediaAssets({ kind: "sticker", query, tag, limit });
        return {
          out: JSON.stringify({
            ok: true,
            total: found.length,
            stickers: found.map((s) => ({
              assetId: s.assetId,
              url: s.url,
              label: s.label,
              caption: s.caption,
              tags: s.tags,
              mimeType: s.mimeType,
            })),
          }),
          step: `在个人表情库找到 ${found.length} 枚表情`,
          data: { total: found.length, stickers: found },
        };
      },
    },
  ],
  promptHint(ctx) {
    const linked = ctx.isPluginEnabled("image-gen");
    return linked
      ? "sticker_create / sticker_pack_create / sticker_search_library（表情包工坊已联动 AI 生图：先查 sticker_search_library 零成本复用已有表情，需要新图时用 sticker_create 或 sticker_pack_create）"
      : "sticker_create / sticker_pack_create / sticker_search_library（表情包工坊当前使用本地矢量表情兜底，启用 AI 生图后可自动升级为真生图表情）";
  },
  healthCheck(ctx) {
    if (ctx.isPluginEnabled("image-gen")) {
      return {
        ok: true,
        state: "ready",
        message: "已就绪（已联动 AI 生图插件）",
      };
    }
    return {
      ok: true,
      state: "ready",
      message: "本地矢量表情兜底就绪（启用 AI 生图可解锁真生图）",
    };
  },
});

export default manifest;
