/**
 * Shared protocol contracts, constants, sanitizers, and deterministic modality classifiers for
 * dynamic upstream plugin model catalogs and usage-driven assistant capability learning.
 */

/** Background SWR refresh threshold for upstream plugin model catalogs (6 hours). */
export const PLUGIN_MODEL_CATALOG_STALE_MS = 6 * 60 * 60 * 1000;
/** Minimum backoff delay before retrying a failed upstream model catalog fetch (1 minute). */
export const PLUGIN_MODEL_CATALOG_RETRY_MIN_MS = 60 * 1000;
/** Maximum exponential backoff delay for repeated upstream model catalog failures (1 hour). */
export const PLUGIN_MODEL_CATALOG_RETRY_MAX_MS = 60 * 60 * 1000;
/** Periodic background SWR scan cadence for enabled dynamic-model plugins (30 minutes). */
export const PLUGIN_MODEL_CATALOG_SYNC_INTERVAL_MS = 30 * 60 * 1000;
/** Maximum model entries retained per plugin catalog snapshot. */
export const PLUGIN_MODEL_CATALOG_MAX_MODELS = 200;
/** Maximum rolling empirical tool observations retained per model. */
export const PLUGIN_MODEL_LEARNING_MAX_OBSERVATIONS_PER_MODEL = 40;
/** Hard character ceiling for learned plugin model context injected into assistant prompts. */
export const PLUGIN_MODEL_LEARNING_PROMPT_MAX_CHARS = 900;
/** Maximum outbound HTTP timeout for fetching upstream plugin `/models` catalogs (10 seconds). */
export const PLUGIN_MODEL_FETCH_TIMEOUT_MS = 10_000;
/** Hard response byte ceiling for upstream `/models` payloads (2 MiB). */
export const PLUGIN_MODEL_FETCH_MAX_BYTES = 2 * 1024 * 1024;
/** Maximum scenario tags retained in `bestScenarios` or `avoidScenarios` per model. */
export const PLUGIN_MODEL_MAX_SCENARIOS = 6;
/** Exponential moving average weight for empirical per-model latency updates. */
export const PLUGIN_MODEL_LATENCY_EMA_ALPHA = 0.35;
/** Maximum safe length for a sanitized single-line upstream model identifier. */
export const PLUGIN_MODEL_MAX_SAFE_ID_CHARS = 96;
/** Default modality rank score for models matching the plugin's modality regex without a family rule. */
export const DEFAULT_MATCHING_MODALITY_RANK_SCORE = 75;
/** Default rank score for custom/other models not matching the plugin's primary modality regex. */
export const NON_MATCHING_MODALITY_RANK_SCORE = 20;
/** Canonical memory store dedup prefix for plugin model capability profiles. */
export const PLUGIN_CAPABILITY_MEMORY_TOPIC_PREFIX = "plugin-cap:";

export const PLUGIN_MODEL_MODALITIES = ["image", "video", "audio", "chat"] as const;
export type PluginModelModality = (typeof PLUGIN_MODEL_MODALITIES)[number];

export interface PluginDynamicModelsSpec { modality: PluginModelModality; refreshable: true; }

export interface PluginModelOption {
  id: string;
  label: string;
  modality: PluginModelModality;
  modalityMatch?: boolean;
  rankScore?: number;
  capabilities: string[];
  strengthsZh: string;
  bestFor: string[];
  source: "upstream" | "fallback";
  addedAt: number;
  deprecated?: boolean;
}

export interface PluginModelCatalogSnapshot {
  pluginId: string;
  provider: string;
  endpointFingerprint: string;
  models: PluginModelOption[];
  fetchedAt: number;
  nextRefreshAt: number;
  addedIds: string[];
  removedIds: string[];
  lastError?: string;
}

export interface PluginModelCapabilityProfile {
  pluginId: string;
  modelId: string;
  modality: PluginModelModality;
  modalityMatch?: boolean;
  rankScore?: number;
  capabilities: string[];
  strengthsZh: string;
  bestFor: string[];
  profiledAt: number;
  source: "upstream" | "fallback";
  deprecated?: boolean;
}

export interface PluginModelUsageRecord {
  pluginId: string;
  modelId: string;
  totalCalls: number;
  okCalls: number;
  failCalls: number;
  avgLatencyMs: number;
  lastUsedAt: number;
  lastOutcome: "ok" | "error";
  lastErrorKind?: string;
  bestScenarios: string[];
  avoidScenarios: string[];
  learnedNoteZh: string;
}

export interface PluginModelFetchDraftRequest {
  values?: Record<string, string | number | boolean>;
  secrets?: Record<string, string>;
  force?: boolean;
}

export interface PluginModelsApiResponse {
  pluginId: string;
  catalog: PluginModelCatalogSnapshot | null;
  profiles: PluginModelCapabilityProfile[];
  usage: PluginModelUsageRecord[];
  stale: boolean;
  refreshing: boolean;
}

export interface PluginLearningApiResponse {
  pluginId: string;
  profiles: PluginModelCapabilityProfile[];
  usage: PluginModelUsageRecord[];
  updatedAt: number;
  memoryTopicKey: string;
}

export interface ClassifiedPluginModelTrait {
  modalityMatch: boolean;
  rankScore: number;
  capabilities: string[];
  strengthsZh: string;
  bestFor: string[];
}

interface ModelTraitRule {
  pattern: RegExp;
  score: number;
  capabilities: readonly string[];
  strengthsZh: string;
  bestFor: readonly string[];
}

const IMAGE_MODALITY_RE =
  /(?:^|[-_/.:])(?:image|imagen|flux|dall-?e|seedream|ideogram|recraft|nano-?banana|gpt-image|midjourney|qwen-image|kolors|sdxl|sd3|stable-diffusion|hidream|bagel|cogview|jimeng|hunyuan-image|wanx|z-image)/i;
const VIDEO_MODALITY_RE =
  /(?:^|[-_/.:])(?:video|veo|sora|kling|runway|hailuo|wan\d|wan-|seedance|luma|vidu|pika|gen-?[34]|minimax-video|cogvideo|hunyuan-video|ray-?2)/i;
const AUDIO_MODALITY_RE =
  /(?:^|[-_/.:])(?:tts|speech|audio|whisper|cosyvoice|minimax-speech|eleven|fish-speech|kokoro|bark|f5-tts|gpt-4o-mini-tts|voice)/i;
const CTRL_AND_BIDI_RE = /[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g;
const PROMPT_INJECTION_DELIMS_RE = /[#<>`]/g;

const IMAGE_RULES: readonly ModelTraitRule[] = [
  { pattern: /gpt-image/i, score: 100, capabilities: ["text2image", "image_edit", "typography"], strengthsZh: "指令遵循与中英文海报排版稳健，支持文生图与改图", bestFor: ["中文海报", "文生图", "精细改图"] },
  { pattern: /nano-?banana|gemini.*image/i, score: 98, capabilities: ["text2image", "image_edit", "multimodal"], strengthsZh: "原生多模态理解与连续改图一致，中文语义还原准确", bestFor: ["多轮改图", "表情贴纸", "文生图"] },
  { pattern: /imagen/i, score: 96, capabilities: ["text2image", "photorealistic"], strengthsZh: "写实光影与材质细节突出，适合摄影质感与商业配图", bestFor: ["写实摄影", "商业配图", "高清文生图"] },
  { pattern: /flux/i, score: 94, capabilities: ["text2image", "photorealistic", "high_detail"], strengthsZh: "构图美学与画面细节丰富，适合插画、概念图与人像", bestFor: ["精品插画", "人像质感", "概念设计"] },
  { pattern: /seedream|qwen-image|kolors|jimeng|wanx/i, score: 92, capabilities: ["text2image", "cn_typography", "poster"], strengthsZh: "中文语境与汉字渲染友好，适合中文海报与国风插画", bestFor: ["中文海报", "国风插画", "日常配图"] },
  { pattern: /ideogram|recraft/i, score: 90, capabilities: ["text2image", "typography", "vector_style"], strengthsZh: "文字排版与平面矢量风格清晰，适合标识与宣传图", bestFor: ["平面海报", "图标设计", "排版文字"] },
  { pattern: /dall-?e|midjourney|sdxl|sd3|stable-diffusion/i, score: 86, capabilities: ["text2image", "stylized"], strengthsZh: "创意艺术表现力强，适合风格化插画与灵感草图", bestFor: ["创意插画", "风格重绘"] },
];

const VIDEO_RULES: readonly ModelTraitRule[] = [
  { pattern: /veo|sora/i, score: 100, capabilities: ["text2video", "image2video", "cinematic"], strengthsZh: "电影级镜头运动与物理一致性高，适合高质量短片", bestFor: ["文生视频", "电影感短片", "图生视频"] },
  { pattern: /kling|seedance|hailuo|vidu/i, score: 96, capabilities: ["text2video", "image2video", "keyframes"], strengthsZh: "主体动作自然且支持首尾帧控制，适合角色动画与剧情分镜", bestFor: ["首尾帧视频", "图生视频", "角色动作"] },
  { pattern: /runway|luma|wan\d|wan-|gen-?[34]/i, score: 92, capabilities: ["text2video", "image2video", "motion"], strengthsZh: "运镜平滑、转场自然，适合创意短片与动态展示", bestFor: ["镜头运动", "图生视频", "创意展示"] },
];

const AUDIO_RULES: readonly ModelTraitRule[] = [
  { pattern: /gpt-4o-mini-tts|tts-1-hd/i, score: 98, capabilities: ["tts", "hd_audio", "expressive"], strengthsZh: "高清晰度自然语调与情感表现力佳，适合长段播报配音", bestFor: ["高质配音", "晨晚报播报", "多语种朗读"] },
  { pattern: /cosyvoice|minimax-speech|fish-speech/i, score: 96, capabilities: ["tts", "cn_natural"], strengthsZh: "中文韵律与停顿自然贴近真人，适合中文口播与旁白", bestFor: ["中文配音", "自然口播", "故事旁白"] },
  { pattern: /tts-1|eleven|kokoro|speech|audio|voice/i, score: 90, capabilities: ["tts", "low_latency"], strengthsZh: "响应速度快、音色稳定，适合日常短句语音合成", bestFor: ["快速播报", "日常配音"] },
];

export function pluginCapabilityMemoryTopicKey(pluginId: string): string {
  return `${PLUGIN_CAPABILITY_MEMORY_TOPIC_PREFIX}${pluginId.trim().toLowerCase()}`;
}

/** Strips newlines, control chars, and Markdown/XML prompt delimiters into a safe single-line token. */
export function sanitizeSafePromptText(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string" || maxChars <= 0) return "";
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(CTRL_AND_BIDI_RE, "")
    .replace(PROMPT_INJECTION_DELIMS_RE, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, maxChars);
}

/**
 * Sanitizes an upstream or user-supplied model ID for safe storage and prompt rendering.
 * Truncates at the first newline/CR so injected trailing instructions are dropped completely,
 * then strips control characters and Markdown/XML control symbols (`#`, `<`, `>`, backticks).
 */
export function sanitizeSafePluginModelId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const firstLine = raw.split(/[\r\n]/)[0] ?? "";
  return sanitizeSafePromptText(firstLine.trim().replace(/^models\//i, ""), PLUGIN_MODEL_MAX_SAFE_ID_CHARS);
}

export function isValidPluginDynamicModelsSpec(raw: unknown): raw is PluginDynamicModelsSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return typeof obj.modality === "string" && (PLUGIN_MODEL_MODALITIES as readonly string[]).includes(obj.modality) && obj.refreshable === true;
}

/** Defensive wire normalizer ensuring malformed/fallback HTTP payloads never crash UI `.map()`. */
export function normalizePluginModelsApiResponse(pluginId: string, raw: unknown): PluginModelsApiResponse {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawCat = obj.catalog && typeof obj.catalog === "object" && !Array.isArray(obj.catalog) ? (obj.catalog as Record<string, unknown>) : null;
  const catalog: PluginModelCatalogSnapshot | null = rawCat && Array.isArray(rawCat.models)
    ? {
        pluginId: typeof rawCat.pluginId === "string" ? rawCat.pluginId : pluginId,
        provider: typeof rawCat.provider === "string" ? rawCat.provider : "openai_compat",
        endpointFingerprint: typeof rawCat.endpointFingerprint === "string" ? rawCat.endpointFingerprint : "",
        models: rawCat.models.filter((m): m is PluginModelOption => Boolean(m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string")),
        fetchedAt: typeof rawCat.fetchedAt === "number" ? rawCat.fetchedAt : 0,
        nextRefreshAt: typeof rawCat.nextRefreshAt === "number" ? rawCat.nextRefreshAt : 0,
        addedIds: Array.isArray(rawCat.addedIds) ? rawCat.addedIds.filter((x): x is string => typeof x === "string") : [],
        removedIds: Array.isArray(rawCat.removedIds) ? rawCat.removedIds.filter((x): x is string => typeof x === "string") : [],
        ...(typeof rawCat.lastError === "string" ? { lastError: rawCat.lastError } : {}),
      }
    : null;
  const profiles = Array.isArray(obj.profiles)
    ? obj.profiles.filter((p): p is PluginModelCapabilityProfile => Boolean(p && typeof p === "object" && typeof (p as { modelId?: unknown }).modelId === "string"))
    : [];
  const usage = Array.isArray(obj.usage)
    ? obj.usage.filter((u): u is PluginModelUsageRecord => Boolean(u && typeof u === "object" && typeof (u as { modelId?: unknown }).modelId === "string"))
    : [];
  return {
    pluginId: typeof obj.pluginId === "string" ? obj.pluginId : pluginId,
    catalog,
    profiles,
    usage,
    stale: typeof obj.stale === "boolean" ? obj.stale : !catalog,
    refreshing: obj.refreshing === true,
  };
}

export function normalizePluginLearningApiResponse(pluginId: string, raw: unknown): PluginLearningApiResponse {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    pluginId: typeof obj.pluginId === "string" ? obj.pluginId : pluginId,
    profiles: Array.isArray(obj.profiles)
      ? obj.profiles.filter((p): p is PluginModelCapabilityProfile => Boolean(p && typeof p === "object" && typeof (p as { modelId?: unknown }).modelId === "string"))
      : [],
    usage: Array.isArray(obj.usage)
      ? obj.usage.filter((u): u is PluginModelUsageRecord => Boolean(u && typeof u === "object" && typeof (u as { modelId?: unknown }).modelId === "string"))
      : [],
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : 0,
    memoryTopicKey: typeof obj.memoryTopicKey === "string" ? obj.memoryTopicKey : pluginCapabilityMemoryTopicKey(pluginId),
  };
}

/** Deterministic modality & capability classifier for any upstream model ID (never hides custom gateway models). */
export function classifyPluginModelCapabilities(modelId: string, modality: PluginModelModality): ClassifiedPluginModelTrait {
  const id = sanitizeSafePluginModelId(modelId);
  const rules = modality === "image" ? IMAGE_RULES : modality === "video" ? VIDEO_RULES : modality === "audio" ? AUDIO_RULES : [];
  for (const rule of rules) {
    if (rule.pattern.test(id)) {
      return { modalityMatch: true, rankScore: rule.score, capabilities: [...rule.capabilities], strengthsZh: rule.strengthsZh, bestFor: [...rule.bestFor] };
    }
  }
  const modalityMatch =
    modality === "image" ? IMAGE_MODALITY_RE.test(id)
      : modality === "video" ? VIDEO_MODALITY_RE.test(id)
        : modality === "audio" ? AUDIO_MODALITY_RE.test(id) : true;
  if (modalityMatch) {
    if (modality === "image") return { modalityMatch: true, rankScore: DEFAULT_MATCHING_MODALITY_RANK_SCORE, capabilities: ["text2image"], strengthsZh: "支持上游文生图任务，具体特长将随调用持续学习", bestFor: ["文生图", "常规配图"] };
    if (modality === "video") return { modalityMatch: true, rankScore: DEFAULT_MATCHING_MODALITY_RANK_SCORE, capabilities: ["text2video"], strengthsZh: "支持上游视频生成任务，具体特长将随调用持续学习", bestFor: ["文生视频", "短片生成"] };
    if (modality === "audio") return { modalityMatch: true, rankScore: DEFAULT_MATCHING_MODALITY_RANK_SCORE, capabilities: ["tts"], strengthsZh: "支持上游语音合成任务，具体特长将随调用持续学习", bestFor: ["语音合成", "文本朗读"] };
    return { modalityMatch: true, rankScore: DEFAULT_MATCHING_MODALITY_RANK_SCORE, capabilities: ["chat"], strengthsZh: "通用上游对话模型，将随实测持续记录表现", bestFor: ["通用推理"] };
  }
  return { modalityMatch: false, rankScore: NON_MATCHING_MODALITY_RANK_SCORE, capabilities: [modality], strengthsZh: "上游自定义或非典型命名模型，已保留可选并将在调用后学习表现", bestFor: ["自定义网关模型"] };
}
