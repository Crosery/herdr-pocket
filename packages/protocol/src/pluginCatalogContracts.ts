import type { AssistantPluginInheritanceView, PluginVerification } from "./pluginVerification.ts";
import type { PluginDynamicModelsSpec } from "./pluginModelCatalog.ts";

export const PLUGIN_SDK_VERSION = 1 as const;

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

export interface AssistantPluginHealth extends AssistantPluginInheritanceView, PluginVerification {
  repairAction?: "configure_plugin" | "enable_dependency" | "enable_opencu" | "install_opencu";
  dependencyId?: string;
  ok: boolean;
  state: "ready" | "needs_config" | "error";
  message: string;
}

export interface AssistantPluginSecretView {
  set: boolean;
  hint: string | null;
}

/** Wire-safe masked plugin parameter view (plaintext secrets never leave the relay). */
export interface AssistantPluginConfigView extends AssistantPluginInheritanceView {
  values: Record<string, string | number | boolean>;
  secrets: Record<string, AssistantPluginSecretView>;
  health?: AssistantPluginHealth;
  updatedAt?: number;
}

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
