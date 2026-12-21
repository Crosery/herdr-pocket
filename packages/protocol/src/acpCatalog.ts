/**
 * Canonical catalog of coding-agent harnesses supported by Assistant ACP mode
 * across hostd, relay, desktop, and mobile, including seeded model options and
 * live-probe catalog merging so switchers open instantaneously without empty states.
 */
import {
  clampThinkingLevel,
  findModelOptionForModel,
  isNonReasoningModelName,
  resolveThinkingLevelsForModel,
} from "./modelsMeta.ts";

export type AcpProbeStatus =
  | "installed"
  | "missing_binary"
  | "auth_required"
  | "timeout"
  | "error"
  | "cancelled";

export interface AcpPromptImageBlock {
  mimeType: string;
  data: string;
}

/** Per-harness spawn-time probe budget for cold-start ACP servers. */
export const ACP_PROBE_TIMEOUT_MS = 18_000;
/** Relay zero-state auto-discovery RPC budget (must exceed cold host single-wave probe). */
export const ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS = 20_000;
/** Relay zero-state discovery cache TTL for successful results. */
export const ACP_ZERO_STATE_CACHE_TTL_MS = 15_000;
/** Relay HTTP discovery RPC budget sent to hostd. */
export const ACP_DISCOVERY_HTTP_TIMEOUT_MS = 28_000;
/** Desktop and mobile HTTP client timeout (must exceed Relay HTTP discovery budget). */
export const ACP_DISCOVERY_CLIENT_TIMEOUT_MS = 32_000;
/** Fast best-effort timeout for `acp.cancel` RPCs fired on caller abort. */
export const ACP_CANCEL_RPC_TIMEOUT_MS = 5_000;
/** Upper bounds for image blocks forwarded through `acp.prompt` (aligned with `ASSISTANT_ATTACHMENT_LIMITS`: 6 images, 5 MiB raw ≈ 6.99M base64 chars). */
export const ACP_MAX_PROMPT_IMAGES = 6;
export const ACP_MAX_IMAGE_BASE64_CHARS = 7_000_000;
/** Progressive-disclosure bounds for large (>500 model) ACP pickers so UI stays responsive while keeping 100% of models reachable. */
export const ACP_PICKER_INITIAL_VISIBLE_MODELS = 60;
export const ACP_PICKER_PAGE_INCREMENT = 120;
export const ACP_PICKER_SEARCH_MAX_RESULTS = 60;
export const ACP_INLINE_INITIAL_VISIBLE_MODELS = 24;
export const ACP_INLINE_SEARCH_THRESHOLD = 12;

export interface AcpProbeStatusPresentation {
  readonly label: string;
  readonly detailLabel: string;
  readonly tone: "ready" | "auth" | "timeout" | "error" | "cancelled" | "missing" | "pending";
  readonly isMissing: boolean;
  readonly retryable: boolean;
  readonly hint: string;
}

export function formatAcpProbeStatus(info: {
  available: boolean;
  probed?: boolean;
  authRequired?: boolean;
  probeStatus?: AcpProbeStatus;
  probeError?: string;
}): AcpProbeStatusPresentation {
  if (info.authRequired || info.probeStatus === "auth_required" || info.probeError === "auth_required") {
    return {
      label: "需先在终端登录",
      detailLabel: "需先在终端登录",
      tone: "auth",
      isMissing: false,
      retryable: true,
      hint: "已检测到本地程序，请先在终端完成一次账号登录后点击重新检测。",
    };
  }
  if (info.available) {
    return {
      label: "已就绪",
      detailLabel: "本机已就绪",
      tone: "ready",
      isMissing: false,
      retryable: false,
      hint: "",
    };
  }
  if (!info.probed) {
    return {
      label: "",
      detailLabel: "本机模型",
      tone: "pending",
      isMissing: false,
      retryable: false,
      hint: "",
    };
  }
  if (
    info.probeStatus === "timeout" ||
    info.probeError === "timeout" ||
    info.probeError === "first_token_timeout"
  ) {
    return {
      label: "探测超时",
      detailLabel: "探测超时",
      tone: "timeout",
      isMissing: false,
      retryable: true,
      hint: "探测进程响应超时，不代表未安装，请点击右上角重新检测。",
    };
  }
  if (
    info.probeStatus === "cancelled" ||
    info.probeError === "cancelled" ||
    info.probeError === "closed"
  ) {
    return {
      label: "探测已取消",
      detailLabel: "探测已取消",
      tone: "cancelled",
      isMissing: false,
      retryable: true,
      hint: "上次探测被中断，不代表未安装，请点击右上角重新检测。",
    };
  }
  if (
    info.probeStatus === "error" ||
    (info.probeError && info.probeError !== "harness_unavailable")
  ) {
    return {
      label: "检测异常",
      detailLabel: "检测异常",
      tone: "error",
      isMissing: false,
      retryable: true,
      hint: "探测过程返回异常，不代表未安装，请点击重新检测或检查终端环境。",
    };
  }
  return {
    label: "未安装",
    detailLabel: "这台电脑未安装",
    tone: "missing",
    isMissing: true,
    retryable: false,
    hint: "",
  };
}

export interface AcpSeedModelOption {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly isDefault?: boolean;
  readonly reasoning?: boolean;
  readonly thinkingLevels?: readonly string[];
}

export interface CommonAcpHarnessEntry {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  /** Primary CLI binary name displayed as a concise command subtitle. */
  readonly cmdHint: string;
  readonly tagline: string;
  /** Shown in primary picks when no host scan has returned yet. */
  readonly featured: boolean;
  /** Whether the harness accepts reasoning effort levels (low/medium/high/xhigh). */
  readonly supportsEffort: boolean;
  /** Built-in seed model options merged under live probed models. */
  readonly seedModels: readonly AcpSeedModelOption[];
}

export const ACP_EFFORT_STOPS = [
  { value: "", label: "默认", description: "跟随智能体默认深度" },
  { value: "low", label: "低", description: "快速响应，适合轻量问答" },
  { value: "medium", label: "中", description: "速度与推理均衡" },
  { value: "high", label: "高", description: "深度思考，适合复杂拆解" },
  { value: "xhigh", label: "极高", description: "全力长程推理" },
] as const;

export const COMMON_ACP_HARNESS_CATALOG: readonly CommonAcpHarnessEntry[] = [
  {
    id: "claude",
    label: "Claude Code",
    shortLabel: "Claude",
    cmdHint: "claude",
    tagline: "复用本机已登录的 Claude Code 账号",
    featured: true,
    supportsEffort: true,
    seedModels: [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", detail: "均衡主力", isDefault: true },
      { id: "claude-opus-4-6", label: "Claude Opus 4.6", detail: "深度推理" },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", detail: "极速轻量" },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    shortLabel: "Codex",
    cmdHint: "codex",
    tagline: "复用本机已登录的 Codex 账号与设置",
    featured: true,
    supportsEffort: true,
    seedModels: [
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        detail: "通用旗舰",
        isDefault: true,
        thinkingLevels: ["low", "medium", "high", "xhigh", "persistent"],
      },
      {
        id: "gpt-5.3-codex",
        label: "GPT-5.3 Codex",
        detail: "代码与工具执行",
        thinkingLevels: ["low", "medium", "high", "xhigh", "persistent"],
      },
      { id: "o3", label: "o3", detail: "多步推理" },
    ],
  },
  {
    id: "omp",
    label: "OMP",
    shortLabel: "OMP",
    cmdHint: "omp",
    tagline: "复用本机已连接的多模型与工具环境",
    featured: true,
    supportsEffort: true,
    seedModels: [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", detail: "推荐" },
      { id: "gpt-5.4", label: "GPT-5.4", detail: "通用" },
    ],
  },
  {
    id: "opencode",
    label: "OpenCode",
    shortLabel: "OpenCode",
    cmdHint: "opencode",
    tagline: "复用本机 OpenCode 已连模型",
    featured: true,
    supportsEffort: true,
    seedModels: [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", detail: "Anthropic" },
      { id: "gpt-5.4", label: "GPT-5.4", detail: "OpenAI" },
    ],
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    shortLabel: "Gemini",
    cmdHint: "gemini",
    tagline: "复用本机已登录的 Gemini 账号",
    featured: true,
    supportsEffort: false,
    seedModels: [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", detail: "长上下文深度推理", isDefault: true },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", detail: "低延迟响应" },
    ],
  },
  {
    id: "cursor",
    label: "Cursor",
    shortLabel: "Cursor",
    cmdHint: "cursor-agent",
    tagline: "复用本机 Cursor Agent 订阅",
    featured: true,
    supportsEffort: true,
    seedModels: [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", detail: "Cursor" },
      { id: "gpt-5.4", label: "GPT-5.4", detail: "Cursor" },
    ],
  },
  {
    id: "prime",
    label: "Prime",
    shortLabel: "Prime",
    cmdHint: "prime",
    tagline: "复用本机 Prime 智能体订阅",
    featured: true,
    supportsEffort: true,
    seedModels: [],
  },
  {
    id: "kimi",
    label: "Kimi CLI",
    shortLabel: "Kimi",
    cmdHint: "kimi",
    tagline: "复用本机 Kimi Code 命令行",
    featured: true,
    supportsEffort: false,
    seedModels: [
      { id: "kimi-k2.5", label: "Kimi K2.5", detail: "主力模型", isDefault: true },
    ],
  },
  {
    id: "mimocode",
    label: "MiMo Code",
    shortLabel: "MiMo",
    cmdHint: "mimo",
    tagline: "复用本机 MiMo 命令行",
    featured: false,
    supportsEffort: false,
    seedModels: [],
  },
  {
    id: "pi",
    label: "Pi",
    shortLabel: "Pi",
    cmdHint: "pi",
    tagline: "复用本机 Pi 智能体凭证",
    featured: false,
    supportsEffort: true,
    seedModels: [],
  },
  {
    id: "codebuddy",
    label: "CodeBuddy",
    shortLabel: "CodeBuddy",
    cmdHint: "codebuddy",
    tagline: "复用本机已登录的 CodeBuddy 账号与模型",
    featured: true,
    supportsEffort: true,
    seedModels: [
      { id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", detail: "主力默认", isDefault: true, thinkingLevels: ["low", "high", "max"] },
      { id: "minimax-m4", label: "MiniMax-M4", detail: "多档推理", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "minimax-m4-highspeed", label: "MiniMax-M4-Highspeed", detail: "极速多档", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "glm-5.4", label: "GLM-5.4", detail: "代码与问答", thinkingLevels: ["low", "high", "max"] },
      { id: "glm-5.3", label: "GLM-5.3", detail: "代码与问答", thinkingLevels: ["low", "high", "max"] },
      { id: "glm-5.3-flash", label: "GLM-5.3-Flash", detail: "轻量快速", thinkingLevels: ["low", "high", "max"] },
      { id: "glm-5.2", label: "GLM-5.2", detail: "深度推理", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "deepseek-v4-pro", label: "DeepSeek-V4-Pro", detail: "深度推理", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "kimi-k3.1-pro", label: "Kimi-K3.1-Pro", detail: "长上下文", thinkingLevels: ["low", "high", "max"] },
      { id: "kimi-k3-1", label: "Kimi-K3", detail: "多档推理", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "kimi-k2.8-preview", label: "Kimi-K2.8-Preview", detail: "预览版", thinkingLevels: ["low", "high", "max"] },
      { id: "mimo-v2.6-pro", label: "Xiaomi MiMo-V2.6-Pro", detail: "多档推理", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "step-5", label: "Step-5", detail: "均衡推理", thinkingLevels: ["low", "medium", "high"] },
      { id: "space-bunny", label: "Space-Bunny", detail: "多档推理", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "minimax-m3.1-flash", label: "MiniMax-M3.1-Flash", detail: "轻量多档", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "hy4std", label: "Hy4", detail: "标准模式", thinkingLevels: ["high"] },
      { id: "hy4flash-free", label: "Hy4 flash", detail: "免费轻量", thinkingLevels: ["high"] },
      { id: "hy4flash", label: "Hy4 flash", detail: "极速轻量", thinkingLevels: ["high"] },
    ],
  },
  {
    id: "workbuddy",
    label: "WorkBuddy",
    shortLabel: "WorkBuddy",
    cmdHint: "workbuddy",
    tagline: "复用本机 WorkBuddy 账号与全部已连模型",
    featured: true,
    supportsEffort: true,
    seedModels: [
      { id: "custom-local:claude-opus-5-5", label: "Claude Opus 5.5", detail: "深度推理", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", detail: "快速响应", thinkingLevels: ["low", "high", "max"] },
      { id: "minimax-m4", label: "MiniMax-M4", detail: "多档推理", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "minimax-m4-highspeed", label: "MiniMax-M4-Highspeed", detail: "极速多档", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "glm-5.4", label: "GLM-5.4", detail: "代码与问答", thinkingLevels: ["low", "high", "max"] },
      { id: "glm-5.3", label: "GLM-5.3", detail: "代码与问答", thinkingLevels: ["low", "high", "max"] },
      { id: "glm-5.3-flash", label: "GLM-5.3-Flash", detail: "轻量快速", thinkingLevels: ["low", "high", "max"] },
      { id: "glm-5.2", label: "GLM-5.2", detail: "深度推理", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "deepseek-v4-pro", label: "DeepSeek-V4-Pro", detail: "深度推理", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "kimi-k3.1-pro", label: "Kimi-K3.1-Pro", detail: "长上下文", thinkingLevels: ["low", "high", "max"] },
      { id: "kimi-k3-1", label: "Kimi-K3", detail: "多档推理", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "kimi-k2.8-preview", label: "Kimi-K2.8-Preview", detail: "预览版", thinkingLevels: ["low", "high", "max"] },
      { id: "mimo-v2.6-pro", label: "Xiaomi MiMo-V2.6-Pro", detail: "多档推理", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "step-5", label: "Step-5", detail: "均衡推理", thinkingLevels: ["low", "medium", "high"] },
      { id: "space-bunny", label: "Space-Bunny", detail: "多档推理", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "minimax-m3.1-flash", label: "MiniMax-M3.1-Flash", detail: "轻量多档", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "hy4std", label: "Hy4", detail: "标准模式", thinkingLevels: ["high"] },
      { id: "hy4flash-free", label: "Hy4 flash", detail: "免费轻量", thinkingLevels: ["high"] },
      { id: "hy4flash", label: "Hy4 flash", detail: "极速轻量", thinkingLevels: ["high"] },
    ],
  },
  {
    id: "dsh",
    label: "DSH",
    shortLabel: "DSH",
    cmdHint: "dsh",
    tagline: "复用本机 DeepSeek Harness 模型与插件环境",
    featured: true,
    supportsEffort: true,
    seedModels: [
      { id: "deepseek-official/deepseek-v4-flash", label: "DeepSeek V4 Flash", detail: "DSH 默认", isDefault: true },
      { id: "deepseek-official/deepseek-v4-pro", label: "DeepSeek V4 Pro", detail: "深度推理" },
    ],
  },
  {
    id: "droid",
    label: "Factory Droid",
    shortLabel: "Droid",
    cmdHint: "droid",
    tagline: "复用本机 Factory Droid 命令行智能体",
    featured: false,
    supportsEffort: true,
    seedModels: [
      { id: "claude-opus-4-6", label: "Claude Opus 4.6", detail: "深度推理" },
      { id: "gpt-5.4", label: "GPT-5.4", detail: "通用旗舰" },
    ],
  },
  {
    id: "amp",
    label: "Amp",
    shortLabel: "Amp",
    cmdHint: "amp",
    tagline: "复用本机 Amp 编程智能体",
    featured: false,
    supportsEffort: true,
    seedModels: [],
  },
  {
    id: "kiro",
    label: "Kiro",
    shortLabel: "Kiro",
    cmdHint: "kiro-cli",
    tagline: "复用本机 Kiro 命令行智能体",
    featured: false,
    supportsEffort: false,
    seedModels: [],
  },
  {
    id: "cline",
    label: "Cline",
    shortLabel: "Cline",
    cmdHint: "cline",
    tagline: "复用本机 Cline 命令行智能体",
    featured: false,
    supportsEffort: true,
    seedModels: [],
  },
  {
    id: "auggie",
    label: "Auggie",
    shortLabel: "Auggie",
    cmdHint: "auggie",
    tagline: "复用本机 Auggie 命令行智能体",
    featured: false,
    supportsEffort: false,
    seedModels: [],
  },
  {
    id: "copilot",
    label: "GitHub Copilot",
    shortLabel: "Copilot",
    cmdHint: "copilot",
    tagline: "复用本机 GitHub Copilot CLI",
    featured: false,
    supportsEffort: true,
    seedModels: [],
  },
  {
    id: "iflow",
    label: "iFlow CLI",
    shortLabel: "iFlow",
    cmdHint: "iflow",
    tagline: "复用本机 iFlow 命令行智能体",
    featured: false,
    supportsEffort: false,
    seedModels: [],
  },
  {
    id: "qwen",
    label: "Qwen Code",
    shortLabel: "Qwen",
    cmdHint: "qwen",
    tagline: "复用本机 Qwen Code 命令行",
    featured: false,
    supportsEffort: false,
    seedModels: [
      { id: "qwen3-coder-plus", label: "Qwen3 Coder Plus", detail: "主力模型", isDefault: true },
    ],
  },
  {
    id: "goose",
    label: "Goose",
    shortLabel: "Goose",
    cmdHint: "goose",
    tagline: "本机 Goose 自动化智能体",
    featured: false,
    supportsEffort: false,
    seedModels: [],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    shortLabel: "Antigravity",
    cmdHint: "agy",
    tagline: "复用本机 Antigravity 账号",
    featured: false,
    supportsEffort: true,
    seedModels: [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", detail: "深度推理" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", detail: "均衡主力" },
    ],
  },
];

const ACP_ENTRY_BY_ID = new Map<string, CommonAcpHarnessEntry>(
  COMMON_ACP_HARNESS_CATALOG.map((item) => [item.id, item]),
);

export function getCommonAcpHarnessEntry(harnessId?: string | null): CommonAcpHarnessEntry | undefined {
  const clean = (harnessId ?? "").trim().toLowerCase();
  return clean ? ACP_ENTRY_BY_ID.get(clean) : undefined;
}

export function formatAcpHarnessLabel(harnessId?: string | null): string {
  const clean = (harnessId ?? "").trim();
  if (!clean) return "电脑智能体";
  return ACP_ENTRY_BY_ID.get(clean.toLowerCase())?.label ?? clean;
}

const CANONICAL_MODEL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-3.5-flash-lite": "Gemini 3.5 Flash-Lite",
  "gemini-3-5-flash-lite": "Gemini 3.5 Flash-Lite",
  "gemini-2.5-pro": "Gemini 2.5 Pro",
  "gemini-2.5-flash": "Gemini 2.5 Flash",
  "gemini-2.5-flash-lite": "Gemini 2.5 Flash-Lite",
  "claude-sonnet-4-6": "Claude Sonnet 4.6",
  "claude-4-6-sonnet": "Claude Sonnet 4.6",
  "claude-opus-4-6": "Claude Opus 4.6",
  "claude-4-6-opus": "Claude Opus 4.6",
  "claude-haiku-4-5": "Claude Haiku 4.5",
  "claude-4-5-haiku": "Claude Haiku 4.5",
  "claude-sonnet-4-5": "Claude Sonnet 4.5",
  "claude-opus-4-5": "Claude Opus 4.5",
  "gpt-5.4": "GPT-5.4",
  "gpt-5.4-pro": "GPT-5.4 Pro",
  "gpt-5.3-codex": "GPT-5.3 Codex",
  "gpt-5": "GPT-5",
  "gpt-4.1": "GPT-4.1",
  "gpt-4o": "GPT-4o",
  "o3": "o3",
  "o4-mini": "o4-mini",
  "kimi-k2.5": "Kimi K2.5",
  "qwen3-coder-plus": "Qwen3 Coder Plus",
};

const HARNESS_DEFAULT_DISPLAY_MODEL: Readonly<Record<string, string>> = {
  claude: "Claude Sonnet 4.6",
  codex: "GPT-5.4",
  gemini: "Gemini 2.5 Pro",
  kimi: "Kimi K2.5",
  qwen: "Qwen3 Coder Plus",
  omp: "默认模型",
  opencode: "默认模型",
  cursor: "默认模型",
  prime: "默认模型",
  pi: "默认模型",
  dsh: "DeepSeek V4 Flash",
  codebuddy: "DeepSeek-V4.1-Flash",
  workbuddy: "默认模型",
  droid: "默认模型",
  amp: "默认模型",
  kiro: "默认模型",
  cline: "默认模型",
  auggie: "默认模型",
  copilot: "默认模型",
  iflow: "默认模型",
  goose: "默认模型",
  mimocode: "MiMo",
  antigravity: "Gemini 2.5 Pro",
};

function humanizeModelSlug(slug: string): string {
  const clean = slug
    .trim()
    .replace(/:(off|none|minimal|min|low|medium|med|high|xhigh|max|ultra|persistent|auto|default)$/i, "")
    .replace(/-\d{8}$/, "");
  if (!clean) return "";
  const lower = clean.toLowerCase();
  if (Object.hasOwn(CANONICAL_MODEL_DISPLAY_NAMES, lower)) {
    return CANONICAL_MODEL_DISPLAY_NAMES[lower]!;
  }
  if (Object.hasOwn(HARNESS_DEFAULT_DISPLAY_MODEL, lower)) {
    return HARNESS_DEFAULT_DISPLAY_MODEL[lower]!;
  }

  // GPT family keeps hyphen after GPT (e.g. gpt-6.3-astra -> GPT-6.3 Astra)
  const gptMatch = /^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(clean);
  if (gptMatch) {
    const ver = gptMatch[1]!;
    const rest = gptMatch[2]
      ? ` ${gptMatch[2]
          .split("-")
          .filter(Boolean)
          .map((w) => (w.length <= 2 ? w.toUpperCase() : w[0]!.toUpperCase() + w.slice(1).toLowerCase()))
          .join(" ")}`
      : "";
    return `GPT-${ver}${rest}`;
  }

  // Claude family normalizes trailing major-minor digits into M.N (e.g. claude-sonnet-4-7 -> Claude Sonnet 4.7)
  const claudeMatch = /^claude-([a-z]+)-(\d+)-(\d+)(?:-(.+))?$/i.exec(clean);
  if (claudeMatch) {
    const tier = claudeMatch[1]![0]!.toUpperCase() + claudeMatch[1]!.slice(1).toLowerCase();
    const ver = `${claudeMatch[2]}.${claudeMatch[3]}`;
    const tail = claudeMatch[4]
      ? ` ${claudeMatch[4]
          .split("-")
          .filter(Boolean)
          .map((w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase())
          .join(" ")}`
      : "";
    return `Claude ${tier} ${ver}${tail}`;
  }

  const normalizedFlashLite = clean.replace(/flash-lite/gi, "Flash\u0000Lite");
  const tokens = normalizedFlashLite.split(/[-_]+/).filter(Boolean);
  return tokens
    .map((tok) => {
      if (tok.includes("\u0000")) return tok.replace(/\u0000/g, "-");
      const low = tok.toLowerCase();
      if (low === "gpt" || low === "glm" || low === "vl" || low === "pro" && false) return low.toUpperCase();
      if (/^(gpt|glm|vl|r1|v2|v3)$/i.test(tok)) return tok.toUpperCase();
      if (/^k\d/i.test(tok)) return tok[0]!.toUpperCase() + tok.slice(1);
      if (/^o\d/i.test(tok)) return tok.toLowerCase();
      if (/^\d/.test(tok)) return tok;
      return tok[0]!.toUpperCase() + tok.slice(1);
    })
    .join(" ");
}

/**
 * Converts any internal model/harness/ACP identifier (e.g. `ACP · omp/google-ai-ultra/gemini-4-hydrogen`,
 * `acp:omp/claude-sonnet-4-6`, `OMP · gemini-4-hydrogen`, `openrouter/openai/gpt-5.4`) into a clean,
 * jargon-free human model display name (`Gemini 4 Hydrogen`, `Claude Sonnet 4.6`, `GPT-5.4`).
 */
export function formatUserModelDisplayName(
  rawModelOrPath?: string | null,
  opts?: { fallback?: string; harnessId?: string | null },
): string {
  const fallback =
    opts?.fallback ??
    (opts?.harnessId
      ? (HARNESS_DEFAULT_DISPLAY_MODEL[opts.harnessId.trim().toLowerCase()] ?? "默认模型")
      : "选择模型");
  let s = (rawModelOrPath ?? "").trim();
  if (!s) return fallback;

  // Strip leading protocol or harness-bullet badges ("ACP · ", "acp:", "OMP · ", "Claude Code · ", etc.)
  s = s.replace(/^acp\s*(?:·|:)\s*/i, "").trim();
  const bulletIdx = s.indexOf("·");
  if (bulletIdx >= 0) {
    const left = s.slice(0, bulletIdx).trim().toLowerCase();
    const isHarnessPrefix =
      left === "acp" ||
      left === "omp" ||
      COMMON_ACP_HARNESS_CATALOG.some(
        (c) =>
          c.id.toLowerCase() === left ||
          c.label.toLowerCase() === left ||
          c.shortLabel.toLowerCase() === left,
      );
    if (isHarnessPrefix) {
      s = s.slice(bulletIdx + 1).trim();
    }
  }
  if (!s || s.toLowerCase() === "default") return fallback;

  // If already a clean multi-word human label without slashes or ACP/OMP jargon, preserve it
  if (!s.includes("/") && /\s/.test(s) && !/\b(?:ACP|OMP)\b/i.test(s)) {
    return s;
  }

  const segments = s
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);
  const SLASH_EFFORT_LEAF_RE = /^(?:off|none|minimal|min|low|medium|med|high|xhigh|max|ultra)$/i;
  let leaf = segments.at(-1) ?? s;
  let slashEffortTag = "";
  if (segments.length >= 2 && SLASH_EFFORT_LEAF_RE.test(leaf)) {
    slashEffortTag = leaf.toLowerCase();
    leaf = segments.at(-2) ?? leaf;
  }
  if (!leaf || leaf.toLowerCase() === "default") {
    const first = segments[0]?.toLowerCase() ?? "";
    return HARNESS_DEFAULT_DISPLAY_MODEL[first] ?? fallback;
  }
  const baseName = humanizeModelSlug(leaf) || fallback;
  return slashEffortTag ? `${baseName} (${slashEffortTag})` : baseName;
}

/**
 * Scrubs internal transport / raw model path labels out of user-facing assistant busy indicators,
 * replacing e.g. `ACP · omp/google-ai-ultra/gemini-4-hydrogen` with vernacular status text.
 */
export function sanitizeAssistantBusyLabel(
  rawLabel?: string | null,
  fallback = "正在思考…",
): string {
  const s = (rawLabel ?? "").trim();
  if (!s) return fallback;
  if (/^(?:acp|omp)\s*(?:·|:|\/|$)/i.test(s)) return fallback;
  if (/[a-z0-9_.-]+\/[a-z0-9_.:-]+/i.test(s)) return fallback;
  if (/^[a-z]+-\d[\w.-]*$/i.test(s)) return fallback;
  if (/^(?:claude(?:\s*code)?|codex|opencode|gemini)\s*·\s*[a-z0-9_.:/-]+$/i.test(s)) return fallback;
  const cleaned = s
    .replace(/\bACP\s*·\s*/gi, "")
    .replace(/\bACP\b/gi, "")
    .trim();
  if (!cleaned || /[a-z0-9_.-]+\/[a-z0-9_.:-]+/i.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function extractModelProviderDetail(id: string, rawLabel: string): { displayLabel: string; providerDetail?: string } {
  // Handle JSON tuple IDs such as `["google","gemini-2.5-flash"]` (e.g. Prime ACP).
  if (id.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(id);
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
        const provider = parsed[0].trim();
        const modelLeaf = parsed[1].trim();
        if (rawLabel && rawLabel !== id && !rawLabel.includes("/")) {
          const alreadyTagged = provider && rawLabel.toLowerCase().includes(`(${provider.toLowerCase()})`);
          return { displayLabel: rawLabel, ...(provider && !alreadyTagged ? { providerDetail: provider } : {}) };
        }
        return {
          displayLabel: formatUserModelDisplayName(modelLeaf, { fallback: modelLeaf }),
          ...(provider ? { providerDetail: provider } : {}),
        };
      }
    } catch {
      // Not a JSON tuple; fall through to path parsing.
    }
  }

  // Handle adapter labels formatted as `"Provider/Human Name"` (e.g. OpenCode/MiMo `"Google/Gemini 4 Neon"`).
  if (rawLabel && rawLabel !== id && rawLabel.includes("/")) {
    const firstSlash = rawLabel.indexOf("/");
    const left = rawLabel.slice(0, firstSlash).trim();
    const right = rawLabel.slice(firstSlash + 1).trim();
    if (left && right) {
      const displayLabel = right.includes("/")
        ? formatUserModelDisplayName(right, { fallback: right })
        : right;
      return { displayLabel, providerDetail: left };
    }
  }

  // Derive provider prefix from slash-delimited IDs (e.g. `openrouter/anthropic/claude-opus-5-5` -> `openrouter/anthropic`,
  // while preserving trailing effort segments like `google/gemini-pro-latest/low` -> provider `google`).
  const slashParts = id.split("/").filter(Boolean);
  const trailingEffort =
    slashParts.length >= 3 && /^(?:off|none|minimal|min|low|medium|med|high|xhigh|max|ultra)$/i.test(slashParts.at(-1)!)
      ? slashParts.at(-1)!
      : "";
  const idProvider = trailingEffort
    ? slashParts.slice(0, -2).join("/").trim() || undefined
    : slashParts.length >= 2
      ? slashParts.slice(0, -1).join("/").trim() || undefined
      : undefined;

  if (rawLabel && rawLabel !== id && !rawLabel.includes("/")) {
    return {
      displayLabel: rawLabel,
      ...(idProvider ? { providerDetail: idProvider } : {}),
    };
  }

  return {
    displayLabel: formatUserModelDisplayName(rawLabel || id, { fallback: id }),
    ...(idProvider ? { providerDetail: idProvider } : {}),
  };
}

/**
 * Merges live probed models over static seed models without duplicates.
 * When live models are returned from the host, they are authoritative for the user's account
 * (seed fallbacks only populate the picker before a live scan completes or when offline).
 * Preserves provider prefixes as `detail`, keeps `isDefault` & `thinkingLevels`, and always
 * ensures any explicit `currentModel` remains selectable.
 */
export function mergeAcpHarnessModelChoices(
  harnessId: string,
  liveModels: ReadonlyArray<{
    id: string;
    label?: string;
    description?: string;
    isDefault?: boolean;
    reasoning?: boolean;
    thinkingLevels?: readonly string[];
  }> = [],
  currentModel?: string | null,
): AcpSeedModelOption[] {
  const out: AcpSeedModelOption[] = [];
  const seen = new Set<string>();
  const entry = getCommonAcpHarnessEntry(harnessId);

  for (const m of liveModels) {
    const id = (m.id ?? "").trim();
    if (!id || id === "default" || seen.has(id)) continue;
    seen.add(id);
    const seedMatch = entry?.seedModels.find((s) => s.id.toLowerCase() === id.toLowerCase());
    const rawLabel = (m.label ?? "").trim();
    const { displayLabel, providerDetail } = extractModelProviderDetail(id, rawLabel);
    const label = displayLabel || formatUserModelDisplayName(rawLabel || id, { harnessId, fallback: id });
    const desc = (m.description ?? "").trim();
    const detail = desc
      ? providerDetail && !desc.toLowerCase().includes(providerDetail.toLowerCase())
        ? `${providerDetail} · ${desc}`
        : desc
      : providerDetail;
    const explicitNonReasoning = m.reasoning === false || (m.thinkingLevels !== undefined && m.thinkingLevels.length === 0);
    const levels = explicitNonReasoning
      ? []
      : m.thinkingLevels !== undefined
        ? m.thinkingLevels
        : seedMatch?.thinkingLevels;
    const reasoning = m.reasoning !== undefined ? m.reasoning : explicitNonReasoning ? false : seedMatch?.reasoning;
    out.push({
      id,
      label,
      ...(detail ? { detail } : {}),
      ...(m.isDefault ? { isDefault: true } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(levels !== undefined ? { thinkingLevels: levels } : {}),
    });
  }

  // Only append static catalog seeds when no live models have been discovered yet,
  // so accounts never see phantom unsupported models mixed into their real probed list.
  if (out.length === 0) {
    for (const seed of entry?.seedModels ?? []) {
      if (seen.has(seed.id)) continue;
      seen.add(seed.id);
      out.push(seed);
    }
  }

  const cur = (currentModel ?? "").trim();
  if (cur && cur !== "default" && !seen.has(cur)) {
    const { displayLabel, providerDetail } = extractModelProviderDetail(cur, "");
    out.unshift({
      id: cur,
      label: displayLabel || formatUserModelDisplayName(cur, { harnessId, fallback: cur }),
      detail: providerDetail ? `${providerDetail} · 当前指定` : "当前指定",
    });
  }
  return out;
}

export interface AcpModelWindowResult<T extends AcpSeedModelOption = AcpSeedModelOption> {
  readonly items: readonly T[];
  readonly totalMatches: number;
  readonly remainingCount: number;
  readonly truncated: boolean;
}

/**
 * Deterministic filter + progressive windowing for large ACP model lists (500+ models).
 * Always matches against both `id`, `label`, and `detail` (so provider prefixes remain searchable),
 * and ensures any currently selected model stays visible inside the active window.
 */
export function filterAndWindowAcpModels<T extends AcpSeedModelOption>(
  models: readonly T[],
  opts: { query?: string; limit?: number; selectedId?: string | null } = {},
): AcpModelWindowResult<T> {
  const q = (opts.query ?? "").trim().toLowerCase();
  const matched = q
    ? models.filter(
        (m) =>
          m.label.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          (m.detail?.toLowerCase().includes(q) ?? false),
      )
    : models;

  const limit = opts.limit !== undefined && opts.limit > 0 ? opts.limit : matched.length;
  if (matched.length <= limit) {
    return {
      items: matched,
      totalMatches: matched.length,
      remainingCount: 0,
      truncated: false,
    };
  }

  const slice = matched.slice(0, limit);
  const selectedId = (opts.selectedId ?? "").trim();
  if (selectedId && !slice.some((m) => m.id === selectedId)) {
    const hit = matched.find((m) => m.id === selectedId);
    if (hit) {
      slice[slice.length - 1] = hit;
    }
  }
  return {
    items: slice,
    totalMatches: matched.length,
    remainingCount: Math.max(0, matched.length - slice.length),
    truncated: true,
  };
}

function unwrapTupleModelId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed.startsWith("[")) return trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[1] === "string" && parsed[1].trim()) {
      return parsed[1].trim();
    }
  } catch {
    // not a JSON tuple
  }
  return trimmed;
}

/**
 * Single source of truth for resolving real supported thinking/effort levels for an ACP
 * harness + model pair across desktop, mobile, and relay.
 *
 * Priority:
 * 1. Explicit live model declaration (`thinkingLevels: []` = explicitly unsupported; non-empty = authoritative).
 * 2. Harness-level `supportsEffort === false` (when the model did not explicitly advertise levels) -> `[]`.
 * 3. Known non-reasoning model name (`isNonReasoningModelName`) -> `[]`.
 * 4. Model-family / harness fallback via `resolveThinkingLevelsForModel` — never fabricating fake levels over `[]`.
 */
export function resolveAcpModelThinkingLevels(opts: {
  harnessId?: string | null;
  modelId?: string | null;
  models?: readonly AcpSeedModelOption[];
  supportsEffort?: boolean;
}): string[] {
  const harnessId = (opts.harnessId ?? "").trim();
  if (!harnessId) return [];
  const harnessEntry = getCommonAcpHarnessEntry(harnessId);
  const candidateId =
    (opts.modelId ?? "").trim() ||
    opts.models?.find((m) => m.isDefault)?.id ||
    opts.models?.[0]?.id ||
    "";

  const catalogModels = (opts.models ?? []).map((m) => ({
    id: m.id,
    label: m.label,
    source: "catalog" as const,
    ...(m.thinkingLevels !== undefined ? { thinkingLevels: [...m.thinkingLevels] } : {}),
    ...(m.reasoning === false || (m.thinkingLevels !== undefined && m.thinkingLevels.length === 0)
      ? { reasoning: false }
      : m.reasoning === true
        ? { reasoning: true }
        : {}),
  }));

  const matched = candidateId
    ? findModelOptionForModel(catalogModels, candidateId, { harness: harnessId })
    : undefined;

  if (matched?.reasoning === false) {
    return [];
  }
  if (matched?.thinkingLevels !== undefined) {
    return [...matched.thinkingLevels];
  }

  if (
    opts.supportsEffort === false ||
    (opts.supportsEffort === undefined && harnessEntry?.supportsEffort === false)
  ) {
    return [];
  }

  const normalizedCandidate = candidateId ? unwrapTupleModelId(candidateId) : "";
  if (normalizedCandidate && isNonReasoningModelName(normalizedCandidate)) {
    return [];
  }

  return resolveThinkingLevelsForModel(
    {
      harness: harnessId,
      modelId: normalizedCandidate || undefined,
      models: catalogModels,
    },
    normalizedCandidate || undefined,
  );
}

/**
 * Clamps or clears an ACP `effort` value when switching harness or model so unsupported
 * models never keep a ghost effort level from a previous model.
 */
export function clampAcpModelEffort(
  levels: readonly string[],
  candidate?: string | null,
  newModelRaw?: string | null,
): string | undefined {
  if (levels.length === 0) return undefined;
  const clean = (candidate ?? "").trim();
  if (!clean) return undefined;
  return clampThinkingLevel(levels, clean, newModelRaw ?? undefined);
}
