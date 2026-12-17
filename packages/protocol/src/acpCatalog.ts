/**
 * Canonical catalog of coding-agent harnesses supported by Assistant ACP mode
 * across hostd, relay, desktop, and mobile, including seeded model options and
 * live-probe catalog merging so switchers open instantaneously without empty states.
 */

export interface AcpSeedModelOption {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly isDefault?: boolean;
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
      { id: "gpt-5.4", label: "GPT-5.4", detail: "通用旗舰", isDefault: true },
      { id: "gpt-5.3-codex", label: "GPT-5.3 Codex", detail: "代码与工具执行" },
      { id: "o3", label: "o3", detail: "多步推理" },
    ],
  },
  {
    id: "omp",
    label: "OMP",
    shortLabel: "OMP",
    cmdHint: "omp",
    tagline: "原生 ACP 高速智能体",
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
    supportsEffort: true,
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
    tagline: "原生 ACP 终端编程智能体",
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
    id: "dsh",
    label: "DSH",
    shortLabel: "DSH",
    cmdHint: "dsh",
    tagline: "本机 DSH 智能终端",
    featured: false,
    supportsEffort: true,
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

/**
 * Merges live probed models over static seed models without duplicates.
 * Always keeps live-discovered models first (since they reflect the user's real account/config.toml),
 * followed by remaining seed models, plus any explicit `currentModel` not yet listed.
 */
export function mergeAcpHarnessModelChoices(
  harnessId: string,
  liveModels: ReadonlyArray<{ id: string; label?: string; description?: string }> = [],
  currentModel?: string | null,
): AcpSeedModelOption[] {
  const out: AcpSeedModelOption[] = [];
  const seen = new Set<string>();

  for (const m of liveModels) {
    const id = (m.id ?? "").trim();
    if (!id || id === "default" || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: (m.label ?? "").trim() || id,
      ...(m.description ? { detail: m.description } : {}),
    });
  }

  const entry = getCommonAcpHarnessEntry(harnessId);
  for (const seed of entry?.seedModels ?? []) {
    if (seen.has(seed.id)) continue;
    seen.add(seed.id);
    out.push(seed);
  }

  const cur = (currentModel ?? "").trim();
  if (cur && cur !== "default" && !seen.has(cur)) {
    out.unshift({ id: cur, label: cur, detail: "当前指定" });
  }
  return out;
}
