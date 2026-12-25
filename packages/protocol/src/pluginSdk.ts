/**
 * Herdr Pocket Assistant Plugin SDK v1 contracts, strict validators, official
 * 15-plugin catalog metadata, and readiness helpers shared across Relay,
 * Desktop, HarmonyOS NEXT, and Mobile.
 */

import {
  isValidPluginDynamicModelsSpec,
  type PluginDynamicModelsSpec,
} from "./pluginModelCatalog.ts";
export * from "./pluginModelCatalog.ts";

export const PLUGIN_SDK_VERSION = 1 as const;

/** Maximum nested `ctx.invokePluginTool(...)` call depth before cycle protection trips. */
export const MAX_PLUGIN_CALL_DEPTH = 4;

/** Relative authenticated REST prefix for Relay-stored plugin media assets. */
export const ASSISTANT_MEDIA_PREFIX = "/v1/assistant/media";

/** Opaque random asset ID format (`med_` + 24 lowercase hex chars = 96 bits entropy). */
export const ASSISTANT_MEDIA_ASSET_ID_RE = /^med_[a-f0-9]{24}$/;

export const CORE_ASSISTANT_PLUGIN_IDS = ["herdr", "uniflo", "browser", "workspace", "webfetch", "webhooks"] as const;

export const SDK_ASSISTANT_PLUGIN_IDS = [
  "image-gen", "video-gen", "sticker-studio", "audio-tts", "diagram-craft",
  "doc-digest", "translate-pro", "rss-radar", "schedule-brief",
] as const;

export const ALL_ASSISTANT_PLUGIN_IDS = [...CORE_ASSISTANT_PLUGIN_IDS, ...SDK_ASSISTANT_PLUGIN_IDS] as const;

export type CoreAssistantPluginId = (typeof CORE_ASSISTANT_PLUGIN_IDS)[number];
export type SdkAssistantPluginId = (typeof SDK_ASSISTANT_PLUGIN_IDS)[number];

export const SDK_PLUGIN_CATEGORIES = ["media", "creative", "productivity", "research", "dev", "social", "automation"] as const;
export type SdkPluginCategory = (typeof SDK_PLUGIN_CATEGORIES)[number];

export const PLUGIN_CONFIG_FIELD_TYPES = ["url", "secret", "string", "select", "number", "boolean"] as const;
export type PluginConfigFieldType = (typeof PLUGIN_CONFIG_FIELD_TYPES)[number];

export interface PluginConfigFieldOption {
  value: string;
  label: string;
}

export interface PluginConfigField {
  key: string;
  label: string;
  type: PluginConfigFieldType;
  placeholder?: string;
  required?: boolean;
  defaultValue?: string | number | boolean;
  options?: readonly PluginConfigFieldOption[];
  help?: string;
  dynamicModels?: PluginDynamicModelsSpec;
}
export type AssistantPluginConfigField = PluginConfigField;

export type AssistantMediaKind = "image" | "sticker" | "video" | "audio" | "svg";

export interface AssistantMediaAssetRecord {
  assetId: string;
  /** Relative authenticated URL (`/v1/assistant/media/<assetId>`). */
  url: string;
  kind: AssistantMediaKind;
  mimeType: string;
  bytes: number;
  label: string;
  caption?: string;
  tags: string[];
  width?: number;
  height?: number;
  durationSec?: number;
  createdAt: number;
  pluginId?: string;
  metadata?: Record<string, unknown>;
}

export interface SaveMediaAssetInput {
  bytes: Uint8Array | string;
  encoding?: "utf8" | "base64";
  mimeType: string;
  kind: AssistantMediaKind;
  label: string;
  caption?: string;
  tags?: readonly string[];
  width?: number;
  height?: number;
  durationSec?: number;
  metadata?: Record<string, unknown>;
}

export interface ListMediaAssetsQuery {
  kind?: AssistantMediaKind;
  tag?: string;
  query?: string;
  limit?: number;
}

export interface AssistantPluginFetchInit {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs?: number;
}

export interface AssistantPluginFetchResponse {
  ok: boolean;
  status: number;
  finalUrl: string;
  contentType: string;
  headers: Record<string, string>;
  text: () => Promise<string>;
  json: <T = unknown>() => Promise<T>;
  bytes: () => Promise<Uint8Array>;
}

export interface AssistantPluginHealth {
  ok: boolean;
  state: "ready" | "needs_config" | "error";
  message: string;
}

export interface AssistantPluginToolImage {
  mime: string;
  data: string;
}

export interface AssistantPluginToolExecutionResult {
  out: string;
  step?: string;
  data?: Record<string, unknown>;
  media?: AssistantMediaAssetRecord[];
  images?: AssistantPluginToolImage[];
}

export interface AssistantPluginContext {
  readonly pluginId: string;
  readonly callDepth: number;
  getConfig(key: string): string | number | boolean | undefined;
  getSecret(key: string): string | undefined;
  isPluginEnabled(pluginId: string): boolean;
  invokePluginTool(
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<AssistantPluginToolExecutionResult>;
  saveMediaAsset(input: SaveMediaAssetInput): Promise<AssistantMediaAssetRecord>;
  listMediaAssets(query?: ListMediaAssetsQuery): Promise<AssistantMediaAssetRecord[]>;
  getMediaAsset(
    assetId: string,
  ): Promise<{ record: AssistantMediaAssetRecord; bytes: Uint8Array } | null>;
  fetchSafe(
    url: string,
    init?: AssistantPluginFetchInit,
  ): Promise<AssistantPluginFetchResponse>;
}

export type AssistantPluginPromptContext = Pick<
  AssistantPluginContext,
  "pluginId" | "getConfig" | "getSecret" | "isPluginEnabled"
>;

export type AssistantPluginHealthContext = Pick<
  AssistantPluginContext,
  "pluginId" | "getConfig" | "getSecret" | "isPluginEnabled" | "fetchSafe"
>;

export interface AssistantPluginToolSpec {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  readOnly?: boolean;
  examples?: readonly string[];
  execute: (
    input: Record<string, unknown>,
    ctx: AssistantPluginContext,
  ) => Promise<AssistantPluginToolExecutionResult>;
}

export interface AssistantPluginManifestV1 {
  sdkVersion: typeof PLUGIN_SDK_VERSION;
  id: string;
  scope: "assistant";
  category: SdkPluginCategory;
  name: string;
  nameZh: string;
  version: string;
  summary: string;
  summaryZh: string;
  icon: string;
  defaultEnabled: boolean;
  requires?: string[];
  configFields?: PluginConfigField[];
  tools: string[];
}

export interface AssistantPluginDefinition {
  manifest: AssistantPluginManifestV1;
  tools: readonly AssistantPluginToolSpec[];
  promptHint?: (ctx: AssistantPluginPromptContext) => string;
  healthCheck?: (
    ctx: AssistantPluginHealthContext,
  ) => Promise<AssistantPluginHealth> | AssistantPluginHealth;
}

export interface AssistantPluginSecretView {
  set: boolean;
  hint: string | null;
}

/** Wire-safe masked plugin parameter view (plaintext secrets never leave the relay). */
export interface AssistantPluginConfigView {
  values: Record<string, string | number | boolean>;
  secrets: Record<string, AssistantPluginSecretView>;
  health?: AssistantPluginHealth;
  updatedAt?: number;
}

export interface AssistantPluginConfigPatch {
  values?: Record<string, string | number | boolean | null>;
  secrets?: Record<string, string | null>;
}

export type AssistantPluginValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;
const FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SDK_CATEGORY_SET = new Set<string>(SDK_PLUGIN_CATEGORIES);
const FIELD_TYPE_SET = new Set<string>(PLUGIN_CONFIG_FIELD_TYPES);

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/** Validates an SDK v1 assistant plugin manifest against strict structural & type rules. */
export function validateAssistantPluginManifestV1(
  raw: unknown,
): AssistantPluginValidationResult<AssistantPluginManifestV1> {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ["manifest must be a plain object"] };
  }
  if (raw.sdkVersion !== PLUGIN_SDK_VERSION) {
    errors.push(`sdkVersion must be ${PLUGIN_SDK_VERSION}`);
  }
  if (typeof raw.id !== "string" || !PLUGIN_ID_RE.test(raw.id)) {
    errors.push("id must match /^[a-z][a-z0-9-]{1,47}$/");
  }
  if (raw.scope !== "assistant") {
    errors.push('scope must be "assistant"');
  }
  if (typeof raw.category !== "string" || !SDK_CATEGORY_SET.has(raw.category)) {
    errors.push(`category must be one of: ${SDK_PLUGIN_CATEGORIES.join(", ")}`);
  }
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    errors.push("name must be a non-empty string");
  }
  if (typeof raw.nameZh !== "string" || !raw.nameZh.trim()) {
    errors.push("nameZh must be a non-empty string");
  }
  if (typeof raw.version !== "string" || !SEMVER_RE.test(raw.version)) {
    errors.push("version must be a valid semver string (x.y.z)");
  }
  if (typeof raw.summary !== "string" || !raw.summary.trim()) {
    errors.push("summary must be a non-empty string");
  }
  if (typeof raw.summaryZh !== "string" || !raw.summaryZh.trim()) {
    errors.push("summaryZh must be a non-empty string");
  }
  if (typeof raw.icon !== "string" || !raw.icon.trim()) {
    errors.push("icon must be a non-empty string");
  }
  if (typeof raw.defaultEnabled !== "boolean") {
    errors.push("defaultEnabled must be a boolean");
  }
  if (!Array.isArray(raw.tools) || raw.tools.length === 0) {
    errors.push("tools must be a non-empty array of tool names");
  } else {
    const seen = new Set<string>();
    for (const toolName of raw.tools) {
      if (typeof toolName !== "string" || !TOOL_NAME_RE.test(toolName)) {
        errors.push(`invalid tool name "${String(toolName)}"`);
      } else if (seen.has(toolName)) {
        errors.push(`duplicate tool name "${toolName}" in manifest.tools`);
      } else {
        seen.add(toolName);
      }
    }
  }
  if (raw.requires !== undefined) {
    if (!Array.isArray(raw.requires)) {
      errors.push("requires must be an array of plugin IDs");
    } else {
      for (const reqId of raw.requires) {
        if (typeof reqId !== "string" || !PLUGIN_ID_RE.test(reqId)) {
          errors.push(`invalid requires plugin id "${String(reqId)}"`);
        } else if (reqId === raw.id) {
          errors.push(`plugin "${raw.id}" cannot require itself`);
        }
      }
    }
  }
  if (raw.configFields !== undefined) {
    if (!Array.isArray(raw.configFields)) {
      errors.push("configFields must be an array");
    } else {
      const seenKeys = new Set<string>();
      for (const field of raw.configFields) {
        if (!isPlainObject(field)) {
          errors.push("each configField must be an object");
          continue;
        }
        if (typeof field.key !== "string" || !FIELD_KEY_RE.test(field.key)) {
          errors.push(`invalid configField key "${String(field.key)}"`);
        } else if (seenKeys.has(field.key)) {
          errors.push(`duplicate configField key "${field.key}"`);
        } else {
          seenKeys.add(field.key);
        }
        if (typeof field.label !== "string" || !field.label.trim()) {
          errors.push(`configField "${String(field.key)}" requires a non-empty label`);
        }
        if (typeof field.type !== "string" || !FIELD_TYPE_SET.has(field.type)) {
          errors.push(`configField "${String(field.key)}" has unsupported type "${String(field.type)}"`);
        }
        if (field.dynamicModels !== undefined && !isValidPluginDynamicModelsSpec(field.dynamicModels)) {
          errors.push(`configField "${String(field.key)}" has invalid dynamicModels spec`);
        }
        if (field.type === "select") {
          if (!Array.isArray(field.options) || field.options.length === 0) {
            errors.push(`select configField "${String(field.key)}" requires non-empty options`);
          } else {
            for (const opt of field.options) {
              if (!isPlainObject(opt) || typeof opt.value !== "string" || typeof opt.label !== "string") {
                errors.push(`select configField "${String(field.key)}" option must have string value and label`);
              }
            }
          }
        }
      }
    }
  }

  return errors.length === 0
    ? { ok: true, value: raw as unknown as AssistantPluginManifestV1 }
    : { ok: false, errors };
}

/** Validates a complete runnable `AssistantPluginDefinition` created via `defineAssistantPlugin`. */
export function validateAssistantPluginDefinition(
  raw: unknown,
): AssistantPluginValidationResult<AssistantPluginDefinition> {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ["plugin definition must be a plain object"] };
  }
  const manifestRes = validateAssistantPluginManifestV1(raw.manifest);
  if (!manifestRes.ok) {
    errors.push(...manifestRes.errors);
  }
  if (!Array.isArray(raw.tools) || raw.tools.length === 0) {
    errors.push("tools must be a non-empty array of tool specs");
  } else {
    const toolNames = new Set<string>();
    for (const tool of raw.tools) {
      if (!isPlainObject(tool)) {
        errors.push("each tool spec must be an object");
        continue;
      }
      if (typeof tool.name !== "string" || !TOOL_NAME_RE.test(tool.name)) {
        errors.push(`invalid tool spec name "${String(tool.name)}"`);
      } else if (toolNames.has(tool.name)) {
        errors.push(`duplicate tool spec "${tool.name}"`);
      } else {
        toolNames.add(tool.name);
      }
      if (typeof tool.description !== "string" || !tool.description.trim()) {
        errors.push(`tool "${String(tool.name)}" requires a non-empty description`);
      }
      if (!isPlainObject(tool.input_schema) || tool.input_schema.type !== "object") {
        errors.push(`tool "${String(tool.name)}" input_schema must be a JSON Schema object`);
      }
      if (typeof tool.execute !== "function") {
        errors.push(`tool "${String(tool.name)}" requires an execute(input, ctx) function`);
      }
    }
    if (manifestRes.ok) {
      const manifestSet = new Set(manifestRes.value.tools);
      for (const name of manifestSet) {
        if (!toolNames.has(name)) {
          errors.push(`manifest declares tool "${name}" missing from definition.tools`);
        }
      }
      for (const name of toolNames) {
        if (!manifestSet.has(name)) {
          errors.push(`definition implements tool "${name}" missing from manifest.tools`);
        }
      }
    }
  }
  if (raw.promptHint !== undefined && typeof raw.promptHint !== "function") {
    errors.push("promptHint must be a function when provided");
  }
  if (raw.healthCheck !== undefined && typeof raw.healthCheck !== "function") {
    errors.push("healthCheck must be a function when provided");
  }
  return errors.length === 0
    ? { ok: true, value: raw as unknown as AssistantPluginDefinition }
    : { ok: false, errors };
}

/**
 * Defines and validates an official or custom Assistant Plugin SDK v1 module.
 * Throws immediately on schema mismatch so broken plugins fail fast at load time.
 */
export function defineAssistantPlugin(
  spec: AssistantPluginDefinition,
): AssistantPluginDefinition {
  const checked = validateAssistantPluginDefinition(spec);
  if (!checked.ok) {
    throw new Error(
      `Invalid Assistant Plugin SDK v1 definition (${spec?.manifest?.id ?? "unknown"}): ${checked.errors.join("; ")}`,
    );
  }
  return checked.value;
}

// ---------------------------------------------------------------------------
// Marketplace Copy-Density & 4-Column Grid Visual Budget Constants (SSOT)
// ---------------------------------------------------------------------------

/** Maximum grapheme clusters for a single marketplace card title (keeps 1-line stability). */
export const MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES = 14 as const;
/** Maximum grapheme clusters for a single marketplace card summary (prevents 3-line overflow). */
export const MARKETPLACE_CARD_DESC_MAX_GRAPHEMES = 28 as const;
/** Maximum visible status/category badges rendered on one marketplace card. */
export const MARKETPLACE_CARD_MAX_BADGES = 1 as const;
/** Maximum grapheme clusters for a section intro / subtitle when shown. */
export const MARKETPLACE_SECTION_INTRO_MAX_GRAPHEMES = 24 as const;
/** Desktop wide-viewport marketplace gallery grid column count. */
export const MARKETPLACE_GRID_DESKTOP_COLUMNS = 4 as const;
/** Maximum tolerated rendered card height drift across columns in the same gallery row (px). */
export const MARKETPLACE_CARD_HEIGHT_TOLERANCE_PX = 2 as const;
/** Maximum tolerated rendered card width drift across columns in the same gallery row (px). */
export const MARKETPLACE_CARD_WIDTH_TOLERANCE_PX = 2 as const;

// ---------------------------------------------------------------------------
// Unified Official 15-Plugin Catalog Metadata (UI-safe SSOT for Desktop & Mobile)
// ---------------------------------------------------------------------------

export type PluginCenterGroupId =
  | "creative-media"
  | "productivity-research"
  | "dev-computer"
  | "automation";

export interface PluginCenterGroupMeta {
  id: PluginCenterGroupId;
  labelZh: string;
  summaryZh: string;
}

export const ASSISTANT_PLUGIN_CATEGORY_GROUPS: readonly PluginCenterGroupMeta[] = [
  {
    id: "creative-media",
    labelZh: "创意媒体",
    summaryZh: "生图、生视频、表情包联动、语音合成与矢量绘图",
  },
  {
    id: "productivity-research",
    labelZh: "信息与效率",
    summaryZh: "长文精读、多语境翻译、RSS 热点雷达与网页阅读",
  },
  {
    id: "dev-computer",
    labelZh: "研发与电脑",
    summaryZh: "终端会话协同、历史检索、AI 浏览器与代码巡检",
  },
  {
    id: "automation",
    labelZh: "自动化",
    summaryZh: "晨晚报汇总编排与外部 Webhook 触发",
  },
] as const;

export type AssistantPluginAudience = "assistant" | "shared" | "agent";

export interface PluginAudienceMeta {
  id: AssistantPluginAudience;
  labelZh: string;
  shortLabelZh: string;
  descriptionZh: string;
}

export const PLUGIN_AUDIENCE_META: Readonly<Record<AssistantPluginAudience, PluginAudienceMeta>> = {
  shared: {
    id: "shared",
    labelZh: "智能体与小羊通用",
    shortLabelZh: "通用",
    descriptionZh: "智能体与小羊通用能力",
  },
  assistant: {
    id: "assistant",
    labelZh: "小羊专属插件",
    shortLabelZh: "小羊专属",
    descriptionZh: "小羊专属创意与资讯工具",
  },
  agent: {
    id: "agent",
    labelZh: "智能体协同守护",
    shortLabelZh: "智能体专用",
    descriptionZh: "终端智能体自动续跑与守护",
  },
};

export interface OfficialAssistantPluginCatalogEntry {
  id: (typeof ALL_ASSISTANT_PLUGIN_IDS)[number];
  audience: "assistant" | "shared";
  group: PluginCenterGroupId;
  category: SdkPluginCategory | "tools";
  name: string;
  nameZh: string;
  version: string;
  summary: string;
  summaryZh: string;
  icon: string;
  defaultEnabled: boolean;
  isSdkPlugin: boolean;
  sdkVersion?: typeof PLUGIN_SDK_VERSION;
  supportsLocalFallback?: boolean;
  requires?: readonly string[];
  tools: readonly string[];
  configFields?: readonly PluginConfigField[];
}

export const OFFICIAL_ASSISTANT_PLUGIN_CATALOG: readonly OfficialAssistantPluginCatalogEntry[] = [
  // ---- Creative & Media (5) ----
  {
    id: "image-gen",
    audience: "assistant",
    group: "creative-media",
    category: "media",
    name: "AI Image Studio",
    nameZh: "AI 生图",
    version: "1.0.0",
    summary: "Generate, restyle, and refine images via OpenAI-compatible, Gemini, or custom HTTP endpoints.",
    summaryZh: "文生图与改图，自动入库",
    icon: "image",
    defaultEnabled: false,
    isSdkPlugin: true,
    sdkVersion: 1,
    tools: ["image_generate", "image_edit", "image_prompt_refine"],
    configFields: [
      {
        key: "provider",
        label: "接口协议",
        type: "select",
        defaultValue: "openai_compat",
        options: [
          { value: "openai_compat", label: "OpenAI 兼容接口" },
          { value: "gemini", label: "Gemini 原生接口" },
          { value: "custom_http", label: "自定义 HTTP 接口" },
        ],
      },
      {
        key: "baseUrl",
        label: "服务地址",
        type: "url",
        required: true,
        placeholder: "https://api.example.com/v1",
      },
      {
        key: "apiKey",
        label: "API 密钥",
        type: "secret",
        required: true,
        placeholder: "输入密钥（服务端加密封存）",
      },
      {
        key: "model",
        label: "默认模型",
        type: "string",
        placeholder: "gpt-image-1",
        defaultValue: "gpt-image-1",
        dynamicModels: { modality: "image", refreshable: true },
      },
    ],
  },
  {
    id: "video-gen",
    audience: "assistant",
    group: "creative-media",
    category: "media",
    name: "AI Video Studio",
    nameZh: "AI 生视频",
    version: "1.0.0",
    summary: "Text-to-video, image-to-video, and keyframe generation with async polling and storyboard planning.",
    summaryZh: "文生/图生视频与首尾帧",
    icon: "film",
    defaultEnabled: false,
    isSdkPlugin: true,
    sdkVersion: 1,
    tools: ["video_generate", "video_job_status", "video_storyboard"],
    configFields: [
      {
        key: "provider",
        label: "接口协议",
        type: "select",
        defaultValue: "openai_compat",
        options: [
          { value: "openai_compat", label: "OpenAI 兼容视频接口" },
          { value: "async_http", label: "通用异步任务接口" },
        ],
      },
      {
        key: "baseUrl",
        label: "服务地址",
        type: "url",
        required: true,
        placeholder: "https://video.example.com/v1",
      },
      {
        key: "apiKey",
        label: "API 密钥",
        type: "secret",
        required: true,
        placeholder: "输入密钥（服务端加密封存）",
      },
      {
        key: "model",
        label: "默认模型",
        type: "string",
        placeholder: "video-gen-1",
        defaultValue: "video-gen-1",
        dynamicModels: { modality: "video", refreshable: true },
      },
    ],
  },
  {
    id: "sticker-studio",
    audience: "assistant",
    group: "creative-media",
    category: "creative",
    name: "Sticker Studio",
    nameZh: "智能表情包工坊",
    version: "1.0.0",
    summary: "Create single stickers, 4-6 expression packs, and search your personal sticker library.",
    summaryZh: "制作与复用个人表情包",
    icon: "smile",
    defaultEnabled: false,
    isSdkPlugin: true,
    sdkVersion: 1,
    supportsLocalFallback: true,
    requires: ["image-gen"],
    tools: ["sticker_create", "sticker_pack_create", "sticker_search_library"],
    configFields: [
      {
        key: "defaultPackStyle",
        label: "默认画风",
        type: "select",
        defaultValue: "mascot",
        options: [
          { value: "mascot", label: "小羊萌宠" },
          { value: "chibi", label: "Q 版卡通" },
          { value: "flat", label: "扁平插画" },
          { value: "clay", label: "黏土立体" },
          { value: "pixel", label: "像素风格" },
        ],
      },
      {
        key: "defaultCharacter",
        label: "默认角色特征",
        type: "string",
        placeholder: "例如：圆润白色小羊、粉色围巾、大眼睛",
      },
    ],
  },
  {
    id: "audio-tts",
    audience: "assistant",
    group: "creative-media",
    category: "media",
    name: "Audio TTS",
    nameZh: "语音合成配音",
    version: "1.0.0",
    summary: "Synthesize natural speech audio clips and browse available voice profiles.",
    summaryZh: "文字转语音与多音色配音",
    icon: "volume-2",
    defaultEnabled: false,
    isSdkPlugin: true,
    sdkVersion: 1,
    tools: ["tts_speak", "tts_list_voices"],
    configFields: [
      {
        key: "provider",
        label: "接口协议",
        type: "select",
        defaultValue: "openai_compat",
        options: [
          { value: "openai_compat", label: "OpenAI 兼容语音接口" },
          { value: "custom_http", label: "自定义 HTTP 语音接口" },
        ],
      },
      {
        key: "baseUrl",
        label: "服务地址",
        type: "url",
        required: true,
        placeholder: "https://tts.example.com/v1",
      },
      {
        key: "apiKey",
        label: "API 密钥",
        type: "secret",
        required: true,
        placeholder: "输入密钥（服务端加密封存）",
      },
      {
        key: "model",
        label: "语音模型",
        type: "string",
        placeholder: "tts-1",
        defaultValue: "tts-1",
        dynamicModels: { modality: "audio", refreshable: true },
      },
      {
        key: "defaultVoice",
        label: "默认音色",
        type: "string",
        placeholder: "alloy",
        defaultValue: "alloy",
      },
    ],
  },
  {
    id: "diagram-craft",
    audience: "assistant",
    group: "creative-media",
    category: "creative",
    name: "Diagram Craft",
    nameZh: "矢量图表绘制",
    version: "1.0.0",
    summary: "Render crisp flowchart, sequence, bar chart, and comparison SVG graphics.",
    summaryZh: "绘制流程图、时序图与图表",
    icon: "git-fork",
    defaultEnabled: false,
    isSdkPlugin: true,
    sdkVersion: 1,
    tools: ["diagram_render_svg"],
    configFields: [
      {
        key: "defaultTheme",
        label: "默认配色",
        type: "select",
        defaultValue: "pink",
        options: [
          { value: "pink", label: "柔和樱粉" },
          { value: "light", label: "浅色清爽" },
          { value: "dark", label: "暗色高对比" },
        ],
      },
    ],
  },

  // ---- Productivity & Research (4) ----
  {
    id: "doc-digest",
    audience: "assistant",
    group: "productivity-research",
    category: "productivity",
    name: "Doc Digest",
    nameZh: "长文精读提炼",
    version: "1.0.0",
    summary: "Extract structured outlines, key points, and concrete action items from long documents.",
    summaryZh: "提炼长文大纲与待办要点",
    icon: "file-text",
    defaultEnabled: false,
    isSdkPlugin: true,
    sdkVersion: 1,
    tools: ["doc_outline_digest", "doc_action_items"],
    configFields: [
      {
        key: "maxBulletCount",
        label: "要点条数上限",
        type: "number",
        defaultValue: 8,
        placeholder: "8",
      },
    ],
  },
  {
    id: "translate-pro",
    audience: "assistant",
    group: "productivity-research",
    category: "productivity",
    name: "Translate Pro",
    nameZh: "多语境精准翻译",
    version: "1.0.0",
    summary: "Prepare domain-aware translation briefs with locked glossaries and verify term consistency.",
    summaryZh: "多语境翻译与术语一致校验",
    icon: "languages",
    defaultEnabled: false,
    isSdkPlugin: true,
    sdkVersion: 1,
    tools: ["translate_prepare_brief", "translate_glossary_check"],
    configFields: [
      {
        key: "defaultTone",
        label: "默认语气",
        type: "select",
        defaultValue: "natural",
        options: [
          { value: "natural", label: "自然地道" },
          { value: "formal", label: "正式商务" },
          { value: "technical", label: "技术严谨" },
          { value: "casual", label: "轻松口语" },
        ],
      },
    ],
  },
  {
    id: "rss-radar",
    audience: "assistant",
    group: "productivity-research",
    category: "research",
    name: "RSS Radar",
    nameZh: "RSS 热点雷达",
    version: "1.0.0",
    summary: "Fetch RSS/Atom feeds with SSRF protection and aggregate topic digests.",
    summaryZh: "拉取 RSS 并按主题聚合",
    icon: "rss",
    defaultEnabled: false,
    isSdkPlugin: true,
    sdkVersion: 1,
    tools: ["rss_fetch_feed", "rss_digest_topics"],
    configFields: [
      {
        key: "defaultFeeds",
        label: "默认订阅地址",
        type: "string",
        placeholder: "多个地址用逗号分隔，例如 https://feeds.example.com/tech.xml",
      },
      {
        key: "maxItemsPerFeed",
        label: "单源拉取条数",
        type: "number",
        defaultValue: 10,
        placeholder: "10",
      },
    ],
  },
  {
    id: "webfetch",
    audience: "shared",
    group: "productivity-research",
    category: "tools",
    name: "Web Search & Reader",
    nameZh: "网络搜索与网页阅读",
    version: "1.0.0",
    summary: "Multi-engine web search and public webpage reading with SSRF protection.",
    summaryZh: "联网搜索与网页正文阅读",
    icon: "book-open",
    defaultEnabled: false,
    isSdkPlugin: false,
    tools: ["web_search", "fetch_webpage"],
  },

  // ---- Dev & Computer (4) ----
  {
    id: "herdr",
    audience: "shared",
    group: "dev-computer",
    category: "tools",
    name: "Herdr",
    nameZh: "Herdr 终端协同",
    version: "1.0.0",
    summary: "Manage spaces, tabs, terminals, and running coding agents.",
    summaryZh: "管理空间、终端与智能体",
    icon: "terminal",
    defaultEnabled: true,
    isSdkPlugin: false,
    tools: [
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
    ],
  },
  {
    id: "uniflo",
    audience: "shared",
    group: "dev-computer",
    category: "tools",
    name: "Uniflo",
    nameZh: "Uniflo 会话记忆",
    version: "1.0.0",
    summary: "Search cross-harness session history, context, and usage statistics.",
    summaryZh: "检索历史会话、上下文与用量",
    icon: "database",
    defaultEnabled: true,
    isSdkPlugin: false,
    tools: ["search_sessions", "list_sessions", "read_session", "resume_session", "usage"],
  },
  {
    id: "browser",
    audience: "shared",
    group: "dev-computer",
    category: "tools",
    name: "AI Browser Control",
    nameZh: "AI 浏览器操作",
    version: "1.0.0",
    summary: "Control the built-in browser to open pages, interact, and inspect network requests.",
    summaryZh: "操控内置浏览器与抓包",
    icon: "globe",
    defaultEnabled: false,
    isSdkPlugin: false,
    tools: ["browser_act", "browser_run", "browser_net"],
  },
  {
    id: "workspace",
    audience: "shared",
    group: "dev-computer",
    category: "tools",
    name: "Workspace & Git",
    nameZh: "代码与 Git",
    version: "1.0.0",
    summary: "Read-only inspection of repository Git status, diffs, and file contents.",
    summaryZh: "只读查看代码与 Git 差异",
    icon: "folder-search",
    defaultEnabled: false,
    isSdkPlugin: false,
    tools: ["inspect_workspace"],
  },

  // ---- Automation (2) ----
  {
    id: "schedule-brief",
    audience: "assistant",
    group: "automation",
    category: "automation",
    name: "Schedule Brief",
    nameZh: "晨晚报汇总编排",
    version: "1.0.0",
    summary: "Compose structured morning, evening, or weekly digests combining tasks and RSS feeds.",
    summaryZh: "自动汇总晨报、晚报与周报",
    icon: "calendar-clock",
    defaultEnabled: false,
    isSdkPlugin: true,
    sdkVersion: 1,
    tools: ["brief_compose_digest"],
    configFields: [
      {
        key: "briefStyle",
        label: "汇总风格",
        type: "select",
        defaultValue: "compact",
        options: [
          { value: "compact", label: "精简速览" },
          { value: "detailed", label: "详细分栏" },
        ],
      },
      {
        key: "includeRss",
        label: "自动汇总订阅源",
        type: "boolean",
        defaultValue: true,
      },
      {
        key: "defaultFeedUrl",
        label: "默认资讯源地址",
        type: "url",
        placeholder: "https://feeds.example.com/daily.xml",
      },
    ],
  },
  {
    id: "webhooks",
    audience: "assistant",
    group: "automation",
    category: "tools",
    name: "Webhook",
    nameZh: "Webhook 通知",
    version: "1.0.0",
    summary: "Connect custom HTTP POST endpoints as assistant tools.",
    summaryZh: "自定义 HTTP 回调通知",
    icon: "webhook",
    defaultEnabled: false,
    isSdkPlugin: false,
    tools: ["webhook_*"],
  },
] as const;

export function getOfficialAssistantPluginMeta(
  id: string,
): OfficialAssistantPluginCatalogEntry | undefined {
  return OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((p) => p.id === id);
}

const SHARED_MARKETPLACE_CAPABILITY_RE = /(?:^|[-_])(?:ai-browser|browser|computer-use|opencu|action-chain)(?:$|[-_])/i;

/**
 * Resolves the canonical usage audience (`assistant` | `shared` | `agent`) for an official
 * assistant plugin ID.
 */
export function resolveAssistantPluginAudience(id: string): AssistantPluginAudience {
  const clean = id.trim().toLowerCase();
  const entry = getOfficialAssistantPluginMeta(clean);
  if (entry) return entry.audience;
  if (SHARED_MARKETPLACE_CAPABILITY_RE.test(clean)) return "shared";
  return "assistant";
}

/**
 * Classifies any extension marketplace item into its canonical human-facing audience bucket:
 * - Webhook / push integrations (`category === "webhook"`) -> `"assistant"` (notification push).
 * - Host capability packs (`ai-browser`, `computer-use`, `action-chain`) -> `"shared"`.
 * - Official assistant catalog IDs -> exact entry audience (`"assistant"` or `"shared"`).
 * - Agent-only workflow / command extensions -> `"agent"`.
 */
export function resolveMarketplaceItemAudience(item: {
  id: string;
  category?: string;
}): AssistantPluginAudience {
  const cleanId = item.id.trim().toLowerCase();
  const category = (item.category ?? "").trim().toLowerCase();
  if (category === "webhook" || category === "notification" || category === "notifications") {
    return "assistant";
  }
  const catalogEntry = getOfficialAssistantPluginMeta(cleanId);
  if (catalogEntry) return catalogEntry.audience;
  if (SHARED_MARKETPLACE_CAPABILITY_RE.test(cleanId)) return "shared";
  if (category === "commands" || category === "workflow" || category === "agent") return "agent";
  if (category === "tools" || category === "browser" || category === "desktop") return "shared";
  return "assistant";
}

export type PluginReadinessTone = "mint" | "sky" | "warn" | "blush" | "neutral";

export interface PluginReadinessSummary {
  state: "ready" | "fallback" | "needs_config" | "needs_dep" | "disabled";
  label: string;
  tone: PluginReadinessTone;
}

/**
 * Pure SSOT readiness badge resolver shared by Desktop & Mobile Plugin Center.
 * Never uses retired UI copy.
 */
export function resolveAssistantPluginReadiness(
  entry: OfficialAssistantPluginCatalogEntry,
  enabled: boolean,
  configView: AssistantPluginConfigView | undefined,
  enabledPlugins: Partial<Record<string, boolean>>,
): PluginReadinessSummary {
  if (!enabled) {
    return { state: "disabled", label: "未启用", tone: "neutral" };
  }
  const missingDeps = (entry.requires ?? []).filter((depId) => enabledPlugins[depId] !== true);
  if (missingDeps.length > 0) {
    if (entry.supportsLocalFallback) {
      return { state: "fallback", label: "本地兜底就绪", tone: "sky" };
    }
    return { state: "needs_dep", label: "需联动启用", tone: "blush" };
  }
  if (configView?.health?.state === "error") {
    return { state: "needs_config", label: "连接异常", tone: "blush" };
  }
  const requiredFields = (entry.configFields ?? []).filter((f) => f.required);
  if (requiredFields.length > 0) {
    const missingRequired = requiredFields.some((f) => {
      if (f.type === "secret") {
        return configView?.secrets?.[f.key]?.set !== true;
      }
      const val = configView?.values?.[f.key];
      return val === undefined || val === null || String(val).trim() === "";
    });
    if (missingRequired) {
      return { state: "needs_config", label: "待填参数", tone: "warn" };
    }
  }
  if (configView?.health) {
    if (configView.health.state === "needs_config") {
      return entry.supportsLocalFallback
        ? { state: "fallback", label: "本地兜底就绪", tone: "sky" }
        : { state: "needs_config", label: "待填参数", tone: "warn" };
    }
  }
  return { state: "ready", label: "已就绪", tone: "mint" };
}
