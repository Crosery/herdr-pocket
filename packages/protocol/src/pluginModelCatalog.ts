/**
 * Shared protocol contracts, constants, and deterministic modality classifiers for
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
/** Canonical memory store dedup prefix for plugin model capability profiles. */
export const PLUGIN_CAPABILITY_MEMORY_TOPIC_PREFIX = "plugin-cap:";

export const PLUGIN_MODEL_MODALITIES = ["image", "video", "audio", "chat"] as const;
export type PluginModelModality = (typeof PLUGIN_MODEL_MODALITIES)[number];

export interface PluginDynamicModelsSpec {
  modality: PluginModelModality;
  refreshable: true;
}

export interface PluginModelOption {
  id: string;
  label: string;
  modality: PluginModelModality;
  /** True when the model ID matches the plugin's target modality heuristics. */
  modalityMatch?: boolean;
  /** Higher score sorts earlier within the same plugin catalog. */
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

export function isValidPluginDynamicModelsSpec(raw: unknown): raw is PluginDynamicModelsSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.modality === "string" &&
    (PLUGIN_MODEL_MODALITIES as readonly string[]).includes(obj.modality) &&
    obj.refreshable === true
  );
}

/**
 * Deterministic, zero-cost modality & capability classifier for any upstream model ID.
 * Never hides custom gateway model names: non-matching IDs keep `modalityMatch: false`
 * with a lower rank score so UI can prioritize matching models while exposing `showAll`.
 */
export function classifyPluginModelCapabilities(
  modelId: string,
  modality: PluginModelModality,
): ClassifiedPluginModelTrait {
  const id = modelId.trim();
  const rules =
    modality === "image" ? IMAGE_RULES : modality === "video" ? VIDEO_RULES : modality === "audio" ? AUDIO_RULES : [];
  for (const rule of rules) {
    if (rule.pattern.test(id)) {
      return { modalityMatch: true, rankScore: rule.score, capabilities: [...rule.capabilities], strengthsZh: rule.strengthsZh, bestFor: [...rule.bestFor] };
    }
  }
  const modalityMatch =
    modality === "image"
      ? IMAGE_MODALITY_RE.test(id)
      : modality === "video"
        ? VIDEO_MODALITY_RE.test(id)
        : modality === "audio"
          ? AUDIO_MODALITY_RE.test(id)
          : true;

  if (modalityMatch) {
    if (modality === "image") return { modalityMatch: true, rankScore: 75, capabilities: ["text2image"], strengthsZh: "支持上游文生图任务，具体特长将随调用持续学习", bestFor: ["文生图", "常规配图"] };
    if (modality === "video") return { modalityMatch: true, rankScore: 75, capabilities: ["text2video"], strengthsZh: "支持上游视频生成任务，具体特长将随调用持续学习", bestFor: ["文生视频", "短片生成"] };
    if (modality === "audio") return { modalityMatch: true, rankScore: 75, capabilities: ["tts"], strengthsZh: "支持上游语音合成任务，具体特长将随调用持续学习", bestFor: ["语音合成", "文本朗读"] };
    return { modalityMatch: true, rankScore: 75, capabilities: ["chat"], strengthsZh: "通用上游对话模型，将随实测持续记录表现", bestFor: ["通用推理"] };
  }
  return {
    modalityMatch: false,
    rankScore: 20,
    capabilities: [modality],
    strengthsZh: "上游自定义或非典型命名模型，已保留可选并将在调用后学习表现",
    bestFor: ["自定义网关模型"],
  };
}
