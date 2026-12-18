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
  dsh: "默认模型",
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
  const leaf = segments.at(-1) ?? s;
  if (!leaf || leaf.toLowerCase() === "default") {
    const first = segments[0]?.toLowerCase() ?? "";
    return HARNESS_DEFAULT_DISPLAY_MODEL[first] ?? fallback;
  }
  return humanizeModelSlug(leaf) || fallback;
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

/**
 * Merges live probed models over static seed models without duplicates.
 * Always keeps live-discovered models first (since they reflect the user's real account/config.toml),
 * followed by remaining seed models, plus any explicit `currentModel` not yet listed.
 */
export function mergeAcpHarnessModelChoices(
  harnessId: string,
  liveModels: ReadonlyArray<{ id: string; label?: string; description?: string; thinkingLevels?: readonly string[] }> = [],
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
    const label =
      rawLabel && rawLabel !== id && !rawLabel.includes("/")
        ? rawLabel
        : formatUserModelDisplayName(rawLabel || id, { harnessId, fallback: id });
    const levels = m.thinkingLevels?.length ? m.thinkingLevels : seedMatch?.thinkingLevels;
    out.push({
      id,
      label,
      ...(m.description ? { detail: m.description } : {}),
      ...(levels?.length ? { thinkingLevels: levels } : {}),
    });
  }

  for (const seed of entry?.seedModels ?? []) {
    if (seen.has(seed.id)) continue;
    seen.add(seed.id);
    out.push(seed);
  }

  const cur = (currentModel ?? "").trim();
  if (cur && cur !== "default" && !seen.has(cur)) {
    out.unshift({
      id: cur,
      label: formatUserModelDisplayName(cur, { harnessId, fallback: cur }),
      detail: "当前指定",
    });
  }
  return out;
}
