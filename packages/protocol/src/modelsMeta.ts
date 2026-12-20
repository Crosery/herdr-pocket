import type { Agent, AgentModelOption, AgentModelsResult } from "./index.ts";
import { canonicalUnifloHarnessId } from "./harnessRegistry.ts";
import { parseDshTuiStatusLine } from "./harnesses/dsh.ts";

/** Canonical thinking/reasoning effort level identifiers across supported harnesses. */
export type AgentThinkingLevel =
  | "off"
  | "none"
  | "minimal"
  | "min"
  | "low"
  | "medium"
  | "med"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent"
  | "auto"
  | "default"
  | "normal"
  | "fast"
  | "smart"
  | "rush"
  | (string & {});

const EFFORT_SUFFIX_RE = /:(off|none|minimal|min|low|medium|med|high|xhigh|max|ultra|persistent|auto|default)$/i;
const TRAILING_HYPHEN_EFFORT_RE = /-(minimal|low|medium|high|xhigh)$/i;
const CONTEXT_TAG_SUFFIX_RE = /\[(?:\d+(?:\.\d+)?[kmg])\]$/i;
const MAX_MODEL_ID_CHARS = 120;
const MAX_MODEL_DISPLAY_CHARS = 80;
const MAX_MODEL_DISPLAY_WORDS = 6;
const MAX_UNKNOWN_FAMILY_HYPHEN_SEGMENTS = 6;
const MAX_PROVIDER_TOKEN_CHARS = 24;
const CJK_OR_FULLWIDTH_RE = /[\u3000-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\uFF00-\uFFEF]/;
const PROSE_OR_CONTROL_PUNCT_RE = /[,;?!`"'=<>#]/;
const MODEL_FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|rs|py|go|java|kt|swift|rb|php|c|cc|cpp|h|hpp|cs|md|mdx|txt|log|json|jsonc|jsonl|yml|yaml|toml|ini|cfg|conf|lock|sh|bash|zsh|fish|ps1|bat|css|scss|less|html|htm|xml|svg|png|jpg|jpeg|webp|gif|mp4|mp3|wav|pdf|zip|tar|gz|apk|dmg|exe|deb|rpm|sql|sqlite|db|wasm|ktx2)(?:$|[-_])/i;
const KNOWN_MODEL_FAMILY_CORE =
  "(?:gpt(?:[\\s._-]|$)|claude(?:[\\s._-]|$)|opus(?:[\\s._-]|$)|sonnet(?:[\\s._-]|$)|haiku(?:[\\s._-]|$)|fable(?:[\\s._-]|$)|gemini(?:[\\s._-]|$)|gemma(?:[\\s._-]|$)|deepseek(?:[\\s._-]|$)|minimax(?:[\\s._-]|$)|mimo(?:[\\s._-]|$)|kimi(?:[\\s._-]|$)|qwen\\d*(?:[\\s._-]|$)|qwq(?:[\\s._-]|$)|qvq(?:[\\s._-]|$)|grok(?:[\\s._-]|$)|glm(?:[\\s._-]|$)|chatglm(?:[\\s._-]|$)|llama(?:[\\s._-]|$)|mistral(?:[\\s._-]|$)|mixtral(?:[\\s._-]|$)|codestral(?:[\\s._-]|$)|codex(?:[\\s._-]|$)|doubao(?:[\\s._-]|$)|hunyuan(?:[\\s._-]|$)|ernie(?:[\\s._-]|$)|stepfun(?:[\\s._-]|$)|baichuan(?:[\\s._-]|$)|internlm(?:[\\s._-]|$)|sonar(?:[\\s._-]|$)|nemotron(?:[\\s._-]|$)|orchestrator(?:\\s*\\([^)]+\\)|[\\s_-]|$)|o[134](?:$|[\\s._-](?:mini|pro|preview|high|medium|low|fast|deep|\\d))|k3(?:$|[\\s._-]))";
const KNOWN_MODEL_FAMILY_RE = new RegExp(`(?:^|[\\s/._-])${KNOWN_MODEL_FAMILY_CORE}`, "i");
const KNOWN_MODEL_FAMILY_START_RE = new RegExp(`^${KNOWN_MODEL_FAMILY_CORE}`, "i");
const KNOWN_MODEL_PROVIDER_PREFIXES = new Set([
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "minimax",
  "moonshot",
  "kimi",
  "qwen",
  "zhipu",
  "zai",
  "xai",
  "grok",
  "meta",
  "mistral",
  "xiaomi",
  "mimo",
  "doubao",
  "bytedance",
  "volcengine",
  "ark",
  "hunyuan",
  "baidu",
  "stepfun",
  "cohere",
  "perplexity",
  "nvidia",
  "openrouter",
  "ollama",
  "groq",
  "together",
  "together_ai",
  "fireworks",
  "fireworks_ai",
  "deepinfra",
  "bedrock",
  "vertex",
  "vertexai",
  "vertex_ai",
  "google-vertex",
  "azure",
  "siliconflow",
  "siliconcloud",
  "dashscope",
  "bailian",
  "gateway",
  "auto",
  "antigravity",
  "claude",
  "codex",
  "gemini",
  "opencode",
  "omp",
  "pi",
]);
const ALWAYS_NON_MODEL_PATH_PREFIXES = new Set([
  "refs",
  "remotes",
  "heads",
  "tags",
  "apps",
  "packages",
  "src",
  "test",
  "tests",
  "docs",
  "scripts",
  "tools",
  "deploy",
  "worktrees",
  "workspaces",
  "projects",
  "repos",
  "users",
  "home",
  "tmp",
  "var",
  "etc",
  "usr",
  "opt",
  "bin",
  "lib",
]);
const GIT_BRANCH_PREFIXES = new Set([
  "dev",
  "feat",
  "feature",
  "fix",
  "bugfix",
  "hotfix",
  "chore",
  "refactor",
  "release",
  "origin",
  "upstream",
]);
const NON_MODEL_STATUS_WORDS = new Set([
  "idle",
  "working",
  "running",
  "thinking",
  "blocked",
  "done",
  "reviewing",
  "waiting",
  "ready",
  "streaming",
  "paused",
  "error",
  "failed",
  "ok",
  "main",
  "master",
  "head",
  "detached",
  "dirty",
  "clean",
  "unknown",
  "none",
  "null",
  "undefined",
  "<synthetic>",
  "synthetic",
  "status",
  "board",
  "swarm",
  "worker",
  "dismiss",
  "cancel",
  "confirm",
  "branch",
  "worktree",
  "git",
  "ctx",
  "context",
  "tokens",
  "tok",
  "cost",
  "usd",
  "mcp",
  "mcps",
  "hooks",
  "tools",
  "files",
  "tasks",
  "left",
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PEER_KEY_RE = /\/(?:hc|herdr|uniflo):[a-z0-9_-]+$/i;
const HC_TERM_WORKTREE_RE = /^t[0-9a-z]{2,4}-[0-9a-f]{6,}/i;
const SWARM_WORKER_SLUG_RE = /^(?:agent-worker|swarm-worker|swarm)-/i;
const ISSUE_PR_REF_RE = /^(?:pr|mr|issue|task|bug|ticket|worktree|branch|batch)[-_#]?\d+$/i;
const TERMINAL_PROSE_OR_BULLET_LINE_RE =
  /^(?:[●○⏺•✓✔✗✘>›❯$#]\s+|[-*+]\s+\S|\[\d{2}:\d{2}(?::\d{2})?\]\s+)/;
const TERMINAL_SWARM_OR_TASK_CHROME_RE =
  /(?:^|\s)(?:Swarm|Agent)\s*\(|\b(?:alt\+s\s+board|alt\+x\s+dismiss|ctrl\+o\s+to\s+(?:expand|collapse|hide))\b|^\s*\[\d{2}:\d{2}(?::\d{2})?\]/i;

function hasMixedHexCommitShaSegment(raw: string): boolean {
  for (const part of raw.split(/[-_/]/)) {
    if (part.length < 7 || part.length > 12) continue;
    if (/^[0-9a-f]+$/i.test(part) && /[0-9]/.test(part) && /[a-f]/i.test(part)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns `true` iff `raw` is structurally plausible as an AI model selector/ID rather than
 * a git branch/worktree slug, commit hash, filesystem path, source file, Swarm row, or prose.
 */
export function isPlausibleModelId(raw?: string | null): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MODEL_ID_CHARS) return false;
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (/[^\x21-\x7e]/.test(trimmed)) return false;
  if (/^(?:https?:\/\/|wss?:\/\/|file:\/\/|git@|~\/|\/|\.\.?\/|[a-z]:\\)/i.test(trimmed)) return false;
  if (trimmed.includes("\\") || PROSE_OR_CONTROL_PUNCT_RE.test(trimmed)) return false;
  if (PEER_KEY_RE.test(trimmed) || UUID_RE.test(trimmed)) return false;

  const base = stripModelEffortSuffix(trimmed).replace(CONTEXT_TAG_SUFFIX_RE, "");
  if (!base) return false;
  if (base.startsWith("@")) {
    return /^@[a-z0-9][a-z0-9._/-]{0,60}$/i.test(base);
  }

  const low = base.toLowerCase();
  if (NON_MODEL_STATUS_WORDS.has(low)) return false;
  if (HC_TERM_WORKTREE_RE.test(low) || SWARM_WORKER_SLUG_RE.test(low) || ISSUE_PR_REF_RE.test(low)) return false;
  if (/^[0-9a-f]{7,40}$/i.test(low)) return false;
  if (MODEL_FILE_EXT_RE.test(low)) return false;

  const parts = low.split("/").filter(Boolean);
  if (parts.length === 0 || base.startsWith("/") || base.endsWith("/") || base.includes("//")) return false;
  const leaf = parts[parts.length - 1]!;
  if (NON_MODEL_STATUS_WORDS.has(leaf) || MODEL_FILE_EXT_RE.test(leaf) || ISSUE_PR_REF_RE.test(leaf)) return false;

  const leafMatchesFamily = KNOWN_MODEL_FAMILY_RE.test(leaf);
  if (parts.length > 1) {
    const first = parts[0]!;
    if (ALWAYS_NON_MODEL_PATH_PREFIXES.has(first)) return false;
    if (GIT_BRANCH_PREFIXES.has(first) && !leafMatchesFamily) return false;
    if (parts.some((seg) => ALWAYS_NON_MODEL_PATH_PREFIXES.has(seg)) && !leafMatchesFamily) return false;
  }

  if (!leafMatchesFamily) {
    if (hasMixedHexCommitShaSegment(leaf)) return false;
    const hyphenSegments = leaf.split("-").filter(Boolean);
    if (hyphenSegments.length >= MAX_UNKNOWN_FAMILY_HYPHEN_SEGMENTS) return false;
  }

  return true;
}

/** Returns the trimmed model ID when `isPlausibleModelId(raw)` passes, else `undefined`. */
export function sanitizePlausibleModelId(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return isPlausibleModelId(trimmed) ? trimmed : undefined;
}

/**
 * Resolves the active model ID across override, RPC catalog, live agent snapshot, and
 * authoritative transcript assistant-turn metadata, skipping any polluted non-model strings.
 */
export function resolveEffectiveModelId(opts: {
  overrideModel?: string | null;
  fetchedModel?: string | null;
  agentModel?: string | null;
  transcriptTurnModel?: string | null;
}): string | undefined {
  return (
    sanitizePlausibleModelId(opts.overrideModel) ??
    sanitizePlausibleModelId(opts.fetchedModel) ??
    sanitizePlausibleModelId(opts.agentModel) ??
    sanitizePlausibleModelId(opts.transcriptTurnModel)
  );
}
const NON_REASONING_MODEL_RE =
  /(?:^|[/:])(?:gemini-(?:1\.[05]|2\.0-(?!flash-thinking)|pro$|pro-orchestrator(?:$|[-_@])|[^/:]*-tts(?:$|[-_@]))|gemma-[23](?:-|$)|gpt-(?:3\.5|4o|4\.1|4\.5|4(?:-|$))|claude-3(?:[.-]5-|-(?:opus|sonnet|haiku)(?:-|$))|(?:mimo-v2\.5-asr|codex-auto-review|gpt-reserve|kimi-for-coding-highspeed|dall-e|omni-moderation|text-moderation)(?:$|[-:@])|[^/:]*(?:embedding|embed|translate|whisper|stt|tts|rerank)(?:$|[-_@.:]))/i;

const MODEL_FAMILY_THINKING_RULES: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^(?:gemini-4-(?:neon|hydrogen)|gemini-helium)(?:$|[-_@])/i, ["low", "medium", "high", "xhigh"]],
  [/^(?:gemini-4-(?:carbon|argon)|gemini-3\.[78])(?:$|[-_@])/i, ["low", "medium", "high"]],
  [/^gemini-4(?:$|[-_.@])/i, ["low", "medium", "high", "xhigh"]],
  [/^gemini-(?:live-)?2\.5(?:$|[-_@])/i, ["minimal", "low", "medium", "high"]],
  [/^gemini-3(?:\.[156])?-flash(?:$|[-_@])/i, ["minimal", "low", "medium", "high"]],
  [/^gemini-3(?:$|[-_.@])/i, ["low", "high"]],
  [/^gemma-4(?:$|[-_.@])/i, ["high"]],
  [/^(?:k3(?:$|[-_.@])|kimi-k2-thinking(?:$|[-_@])|kimi-for-coding(?:$|[-_@])|kimi-k3\.1(?:$|[-_.@])|kimi-k2\.8(?:$|[-_.@]))/i, ["low", "high", "max"]],
  [/^kimi-k3(?:-1)?(?:$|[-_.@])/i, ["low", "medium", "high", "xhigh"]],
  [/^kimi-k2\.5(?:$|[-_.@])/i, ["low", "medium", "high"]],
  [/^claude-(?:(?:opus|sonnet|haiku|fable)-)?(?:4[-.][789]|5(?:[-.]\d+)?)(?:$|[-_@[])/i, ["low", "medium", "high", "xhigh", "max"]],
  [/^claude-(?:(?:opus|sonnet|haiku|fable)-)?4[-.]6(?:$|[-_@[])/i, ["low", "medium", "high", "max"]],
  [/^claude-(?:(?:(?:opus|sonnet|haiku|fable)-)?4(?:[-.][0-5])?|3[-.]7)(?:$|[-_@[])/i, ["low", "medium", "high"]],
  [/^(?:gpt-(?:5\.[2-9]\d*|6(?:\.\d+)?)|(?:.*-)?codex|mimo-v2\.6)(?:$|[-_.@])/i, ["low", "medium", "high", "xhigh"]],
  [/^(?:minimax-m4|minimax-m3\.1-flash|space-bunny)(?:$|[-_.@])/i, ["low", "medium", "high", "xhigh", "max"]],
  [/^glm-5\.[34](?:$|[-_.@])/i, ["low", "high", "max"]],
  [/^glm-5\.2(?:$|[-_.@])/i, ["low", "medium", "high", "xhigh"]],
  [/^(?:minimax-m[23](?:\.\d+)?|deepseek-(?:deepseek-)?(?:r1|reasoner|chat|flash|v[34](?:\.\d+)?)|grok-[34](?:\.\d+)?|qwen3(?:\.\d+)?|qwq|qvq|glm-(?:4\.[5-9]|5(?:\.\d+)?)|step-5)(?:$|[-_.@])/i, ["low", "medium", "high"]],
  [/^(?:o1|o3|o4-mini|gpt-5(?:\.[01]|-(?:mini|nano))?)(?:$|[-_@])/i, ["low", "medium", "high"]],
];

const GPT_OSS_EFFORT_RE = /^gpt-oss-.+-(minimal|low|medium|high|xhigh|max)$/i;

function ownGet<V>(record: Readonly<Record<string, V>> | undefined, key: string): V | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

const EFFORT_RANK: Record<string, number> = {
  off: 0,
  none: 0,
  disabled: 0,
  minimal: 1,
  min: 1,
  low: 2,
  medium: 3,
  med: 3,
  normal: 3,
  smart: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8,
  fast: 4,
  rush: 5,
};

/** Canonical OMP role slots configured under `modelRoles` in `~/.omp/agent/config.yml`. */
export const OMP_MODEL_ROLES = ["default", "smol", "slow", "plan", "commit"] as const;
export type OmpModelRole = (typeof OMP_MODEL_ROLES)[number];

/** Quick role alias selectors supported by `omp`'s `/switch @<role>` command. */
export const OMP_QUICK_ROLE_CHIPS: readonly Exclude<OmpModelRole, "commit">[] = [
  "default",
  "smol",
  "slow",
  "plan",
];

/** Canonical default thinking/reasoning effort levels supported per normalized harness family. */
export const HARNESS_DEFAULT_THINKING_LEVELS: Record<string, readonly string[]> = {
  omp: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"],
  pi: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  claude: ["low", "medium", "high", "xhigh", "max", "auto"],
  codex: ["low", "medium", "high", "xhigh"],
  antigravity: ["low", "medium", "high", "xhigh", "max"],
  gemini: ["low", "medium", "high"],
  opencode: ["low", "medium", "high", "max"],
  kilo: ["low", "medium", "high", "max"],
  dsh: ["low", "medium", "high"],
  hermes: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
  grok: ["low", "medium", "high", "xhigh"],
  aider: ["low", "medium", "high"],
  factory: ["normal", "fast"],
  amp: ["smart", "rush"],
  cursor: ["low", "medium", "high"],
  kimi: ["low", "medium", "high"],
  qwen: ["low", "medium", "high"],
  qoder: ["low", "medium", "high"],
  codebuddy: ["low", "medium", "high"],
  workbuddy: ["low", "medium", "high"],
  minimax: ["low", "medium", "high"],
  mimocode: ["low", "medium", "high", "xhigh"],
  zcode: ["low", "medium", "high"],
  cline: ["low", "medium", "high"],
  roo: ["low", "medium", "high"],
  kodu: ["low", "medium", "high"],
  kiro: ["low", "medium", "high"],
  copilot: ["low", "medium", "high"],
  devin: ["low", "medium", "high"],
  craft: ["low", "medium", "high"],
  openclaw: ["low", "medium", "high"],
  crosery: ["low", "medium", "high", "xhigh", "max", "auto"],
  prime: ["low", "medium", "high", "xhigh", "max"],
  commandcode: ["low", "medium", "high", "xhigh", "max", "auto"],
  reasonix: ["low", "medium", "high", "xhigh", "max", "auto"],
  crush: ["low", "medium", "high", "max"],
  deveco: ["low", "medium", "high", "max"],
  iflow: ["low", "medium", "high"],
  goose: ["low", "medium", "high"],
};

/** Strips a trailing `:effort` modifier (such as `:high`) from an omp/pi selector without disturbing tags like `:8b`. */
export function stripModelEffortSuffix(modelId?: string | null): string {
  return (modelId ?? "").trim().replace(EFFORT_SUFFIX_RE, "");
}

/** Codex providers and variants may expose different effort lists for the same leaf. */
export function sameModelId(left?: string, right?: string): boolean {
  return stripModelEffortSuffix(left).toLowerCase() === stripModelEffortSuffix(right).toLowerCase();
}

/** Normalizes any harness identifier into its canonical CLI/family key for model & effort switching. */
export function normalizeSwitchHarness(raw?: string | null): string {
  const canonical = canonicalUnifloHarnessId(raw);
  if (!canonical) return "generic";
  const h = canonical;
  if (h.includes("claude") || h === "crosery" || h === "commandcode" || h === "reasonix") return "claude";
  if (h === "prime") return "prime";
  if (h === "omp" || h.includes("oh-my-pi")) return "omp";
  if (h === "pi" || h.includes("pi-mono")) return "pi";
  if (h.includes("codex")) return "codex";
  if (h.includes("antigravity") || h === "agy") return "antigravity";
  if (h.includes("gemini")) return "gemini";
  if (h.includes("deepseek") || h === "dsh") return "dsh";
  if (h.includes("opencode") || h.includes("kilo") || h.includes("crush") || h.includes("deveco")) return "opencode";
  if (h.includes("hermes")) return "hermes";
  if (h.includes("grok")) return "grok";
  if (h.includes("aider")) return "aider";
  if (h.includes("factory") || h === "droid") return "factory";
  if (h.includes("cursor")) return "cursor";
  if (h.includes("kimi")) return "kimi";
  if (h.includes("qwen")) return "qwen";
  if (h.includes("qoder")) return "qoder";
  if (h.includes("codebuddy")) return "codebuddy";
  if (h.includes("workbuddy")) return "workbuddy";
  if (h.includes("minimax") || h === "mcode") return "minimax";
  if (h.includes("mimocode") || h === "mimo") return "mimocode";
  if (h.includes("zcode")) return "zcode";
  if (h.includes("goose")) return "goose";
  if (h === "amp") return "amp";
  return h;
}

function unwrapJsonTupleModelId(raw: string): string {
  const s = raw.trim();
  if (!s.startsWith("[")) return s;
  try {
    const parsed: unknown = JSON.parse(s);
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[1] === "string" && parsed[1].trim()) {
      const prov = typeof parsed[0] === "string" ? parsed[0].trim() : "";
      const leaf = parsed[1].trim();
      return prov && !leaf.includes("/") ? `${prov}/${leaf}` : leaf;
    }
  } catch {
    // not a JSON tuple
  }
  return s;
}

/** Default general-purpose reasoning effort stops for cloud/local HTTP API models not marked non-reasoning. */
export const DEFAULT_HTTP_MODEL_THINKING_LEVELS: readonly string[] = ["low", "medium", "high"] as const;

export interface ResolveHttpModelThinkingLevelsInput {
  modelId?: string | null;
  protocol?: string | null;
  provider?: string | null;
  reasoning?: boolean;
  thinkingLevels?: readonly string[];
}

/**
 * Single source of truth for resolving supported thinking/reasoning effort levels for
 * cloud & local HTTP API models across Desktop, Mobile, and Relay.
 *
 * Only hides thinking effort when a model is explicitly marked `reasoning: false` /
 * `thinkingLevels: []`, or matches a known non-reasoning model pattern (`gpt-4o-mini`,
 * `claude-3-haiku`, `gemini-2.0-flash`, `text-embedding-*`, etc.). Never drops unfamiliar
 * new/custom reasoning-capable HTTP API models behind a narrow whitelist.
 */
export function resolveHttpModelThinkingLevels(
  opts: ResolveHttpModelThinkingLevelsInput,
): string[] {
  if (opts.reasoning === false) return [];
  if (opts.thinkingLevels !== undefined) return [...opts.thinkingLevels];
  const raw = (opts.modelId ?? "").trim();
  if (!raw) return [];
  const base = stripModelEffortSuffix(unwrapJsonTupleModelId(raw));
  if (!base || base.startsWith("@")) return [];
  if (NON_REASONING_MODEL_RE.test(base)) return [];
  const familyLevels = matchExplicitModelFamilyLevels(base);
  if (familyLevels) return [...familyLevels];
  return [...DEFAULT_HTTP_MODEL_THINKING_LEVELS];
}

/** Returns true when `modelId` matches an explicit non-reasoning model pattern. */
export function isNonReasoningModelName(modelId?: string | null): boolean {
  const base = stripModelEffortSuffix(unwrapJsonTupleModelId(modelId ?? ""));
  return Boolean(base) && NON_REASONING_MODEL_RE.test(base);
}

function matchExplicitModelFamilyLevels(baseModel: string): readonly string[] | undefined {
  const unwrapped = unwrapJsonTupleModelId(baseModel);
  const leaf = unwrapped.trim().split("/").pop()?.replace(/^custom-local:/i, "").toLowerCase() ?? "";
  if (!leaf || leaf.startsWith("@")) return undefined;
  const ossMatch = GPT_OSS_EFFORT_RE.exec(leaf);
  if (ossMatch?.[1]) return [ossMatch[1].toLowerCase()];
  for (const [re, levels] of MODEL_FAMILY_THINKING_RULES) {
    if (re.test(leaf)) return levels;
  }
  return undefined;
}

/**
 * Infers per-model thinking effort levels from the model family first, falling back to harness
 * defaults only when `modelId` is empty or unknown. Explicit non-reasoning models stay `[]`
 * even when earlier session turns emitted reasoning events.
 */
export function inferModelThinkingLevels(
  harness?: string | null,
  modelId?: string,
  opts?: { hasReasoningEvents?: boolean; reasoning?: boolean },
): string[] {
  const hNorm = normalizeSwitchHarness(harness);
  const defaults = ownGet(HARNESS_DEFAULT_THINKING_LEVELS, hNorm);
  const fallbackLevels = defaults
    ? [...defaults]
    : opts?.hasReasoningEvents || opts?.reasoning === true
      ? ["low", "medium", "high"]
      : [];

  if (opts?.reasoning === false) {
    return [];
  }

  const trimmed = modelId?.trim() || "";
  if (!trimmed) {
    return fallbackLevels;
  }

  const base = stripModelEffortSuffix(unwrapJsonTupleModelId(trimmed));
  if (!base || base.startsWith("@")) {
    return fallbackLevels;
  }

  if (NON_REASONING_MODEL_RE.test(base)) {
    return [];
  }

  const familyLevels = matchExplicitModelFamilyLevels(base);
  if (familyLevels) {
    return [...familyLevels];
  }

  return fallbackLevels;
}

/** Extracts an explicit `:effort` or trailing `-effort` modifier from a raw model string. */
export function extractModelExplicitEffort(rawModel?: string): string | undefined {
  const trimmed = rawModel?.trim() || "";
  if (!trimmed) return undefined;
  const base = stripModelEffortSuffix(trimmed);
  if (base !== trimmed && trimmed.length > base.length + 1) {
    return trimmed.slice(base.length + 1).toLowerCase();
  }
  const hm = TRAILING_HYPHEN_EFFORT_RE.exec(base);
  return hm?.[1]?.toLowerCase();
}

/** Resolves the matching `AgentModelOption` from a catalog list for `modelId` (including `@role` and `effortModelMap`). */
export function findModelOptionForModel(
  models: readonly AgentModelOption[] | undefined,
  modelId?: string,
  opts?: { harness?: string; modelRoles?: Record<string, string> },
): AgentModelOption | undefined {
  if (!models?.length || !modelId?.trim()) return undefined;
  let target = modelId.trim();
  if (target.startsWith("@") && opts?.harness && normalizeSwitchHarness(opts.harness) === "omp") {
    const roleModel = ownGet(opts.modelRoles, target.slice(1).toLowerCase());
    if (typeof roleModel === "string") target = roleModel;
  }
  const clean = stripModelEffortSuffix(target).toLowerCase();
  if (!clean) return undefined;

  const exact = models.find((m) => m.id.toLowerCase() === clean);
  if (exact) return exact;

  const viaEffortMap = models.find((m) =>
    m.effortModelMap ? Object.values(m.effortModelMap).some((v) => v?.toLowerCase() === clean) : false,
  );
  if (viaEffortMap) return viaEffortMap;

  if (!clean.includes("/") && normalizeSwitchHarness(opts?.harness) !== "codex") {
    const suffixMatches = models.filter((m) => m.id.toLowerCase().endsWith(`/${clean}`));
    if (suffixMatches.length === 1) return suffixMatches[0];
  }
  return undefined;
}

export interface ResolveThinkingLevelsInput {
  harness?: string | null;
  models?: readonly AgentModelOption[];
  currentModel?: string;
  currentThinking?: string;
  modelId?: string;
  thinkingLevels?: readonly string[];
  modelRoles?: Record<string, string>;
  hasReasoningEvents?: boolean;
}

/**
 * Dynamically resolves the supported thinking levels for a specific model (never a static union across models).
 */
export function resolveThinkingLevelsForModel(
  catalogOrOpts: ResolveThinkingLevelsInput,
  modelId?: string,
  opts?: { hasReasoningEvents?: boolean },
): string[] {
  const harness = catalogOrOpts.harness;
  const hasReasoningEvents = opts?.hasReasoningEvents ?? catalogOrOpts.hasReasoningEvents;
  let target = (modelId ?? catalogOrOpts.modelId ?? catalogOrOpts.currentModel ?? "").trim();

  if (target.startsWith("@") && normalizeSwitchHarness(harness) === "omp") {
    const roleModel = ownGet(catalogOrOpts.modelRoles, target.slice(1).toLowerCase());
    if (typeof roleModel === "string") target = roleModel;
  }

  const clean = stripModelEffortSuffix(target);
  if (!clean || clean.startsWith("@")) {
    return inferModelThinkingLevels(harness, undefined, { hasReasoningEvents });
  }

  const matched = findModelOptionForModel(catalogOrOpts.models, clean, {
    harness: harness ?? undefined,
    modelRoles: catalogOrOpts.modelRoles,
  });

  const id = matched?.id ?? clean;
  if (matched?.reasoning === false || isNonReasoningModelName(id)) return [];
  const current = stripModelEffortSuffix(catalogOrOpts.currentModel).toLowerCase();
  const isCurrent = Boolean(current && (current === clean.toLowerCase() || current === id.toLowerCase()));
  const codexGpt = normalizeSwitchHarness(harness) === "codex" && /(?:^|\/)gpt-/i.test(clean);
  const declared = matched?.thinkingLevels;
  if (declared?.length === 0 && matched?.reasoning !== true) return [];
  const useCurrent = isCurrent && (codexGpt || !matchExplicitModelFamilyLevels(id));
  const levels = declared?.length ? declared
    : useCurrent && catalogOrOpts.thinkingLevels?.length ? catalogOrOpts.thinkingLevels
    : inferModelThinkingLevels(harness, id, { hasReasoningEvents, reasoning: matched?.reasoning });
  // The long-task mode is an exact Codex capability, never a model-family default.
  const result = levels.filter(level => level !== "persistent" || codexGpt);
  const active = catalogOrOpts.currentThinking?.toLowerCase();
  if (codexGpt && isCurrent && active && (active === "persistent" || active === "ultra" || active === "max") && !result.includes(active)) {
    result.push(active);
  }
  return result;
}

/** Clamps a candidate thinking effort to a valid level in `levels`, preferring any explicit suffix on `newModelRaw`. */
export function clampThinkingLevel(
  levels: readonly string[],
  candidate?: string,
  newModelRaw?: string,
): string | undefined {
  if (levels.length === 0) return undefined;
  const lowerLevels = levels.map((l) => l.toLowerCase());

  if (newModelRaw) {
    const explicit = extractModelExplicitEffort(newModelRaw);
    if (explicit) {
      const idx = lowerLevels.indexOf(explicit);
      if (idx >= 0) return levels[idx]!;
      if (explicit === "persistent") return undefined;
    }
  }

  const cleanCandidate = candidate?.trim().toLowerCase();
  if (!cleanCandidate) {
    return levels.length === 1 && lowerLevels[0] !== "persistent" ? levels[0]! : undefined;
  }

  const exactIdx = lowerLevels.indexOf(cleanCandidate);
  if (exactIdx >= 0) return levels[exactIdx]!;

  // Persistent is opt-in, not the nearest substitute for a numeric reasoning rank.
  if (cleanCandidate === "persistent") return undefined;
  const targetRank = ownGet(EFFORT_RANK, cleanCandidate);
  if (targetRank === undefined) {
    for (const pref of ["medium", "high", "low"]) {
      const idx = lowerLevels.indexOf(pref);
      if (idx >= 0) return levels[idx]!;
    }
    return levels.find(level => level.toLowerCase() !== "persistent");
  }

  let bestIdx = lowerLevels.findIndex(level => level !== "persistent");
  let bestDist = Infinity;
  let bestRank = -1;
  for (let i = 0; i < lowerLevels.length; i++) {
    if (lowerLevels[i] === "persistent") continue;
    const r = ownGet(EFFORT_RANK, lowerLevels[i]!);
    if (r === undefined) continue;
    const dist = Math.abs(r - targetRank);
    if (dist < bestDist || (dist === bestDist && r > bestRank)) {
      bestDist = dist;
      bestIdx = i;
      bestRank = r;
    }
  }
  return levels[bestIdx];
}

/**
 * Synchronously infers normalized model ID, current thinking effort, and per-model thinking levels
 * from a harness name and optional raw model string so UI controls can render with 0ms wait.
 */
export function inferAgentModelAndThinking(
  harness?: string | null,
  rawModel?: string,
  opts?: { hasReasoningEvents?: boolean; thinkingLevel?: string },
): { currentModel?: string; currentThinking?: string; thinkingLevels?: string[] } {
  const hNorm = normalizeSwitchHarness(harness);
  const hasKnownHarness = Boolean(ownGet(HARNESS_DEFAULT_THINKING_LEVELS, hNorm));
  const explicitOptThinking = opts?.thinkingLevel?.trim().toLowerCase() || undefined;
  const trimmed = rawModel?.trim() || "";
  if (!trimmed) {
    const fallbackLevels = inferModelThinkingLevels(harness, undefined, opts);
    if (hNorm === "codex" && explicitOptThinking === "persistent") fallbackLevels.push("persistent");
    const currentThinking =
      fallbackLevels.length > 0
        ? clampThinkingLevel(fallbackLevels, explicitOptThinking)
        : explicitOptThinking;
    return {
      ...(currentThinking ? { currentThinking } : {}),
      ...(fallbackLevels.length ? { thinkingLevels: fallbackLevels } : {}),
    };
  }

  const base = stripModelEffortSuffix(trimmed);
  const colonEffort =
    base !== trimmed && trimmed.length > base.length + 1
      ? trimmed.slice(base.length + 1).toLowerCase()
      : undefined;

  if (NON_REASONING_MODEL_RE.test(base)) {
    return { currentModel: base, thinkingLevels: [] };
  }

  let hyphenEffort: string | undefined;
  if (!colonEffort) {
    const hm = TRAILING_HYPHEN_EFFORT_RE.exec(base);
    if (hm?.[1]) hyphenEffort = hm[1].toLowerCase();
  }

  const levels = inferModelThinkingLevels(harness, base, opts);
  const thinkingLevels =
    levels.length > 0
      ? levels
      : hasKnownHarness || opts?.hasReasoningEvents || Boolean(matchExplicitModelFamilyLevels(base))
        ? levels
        : undefined;
  const rawThinking = colonEffort ?? hyphenEffort ?? explicitOptThinking;
  if (hNorm === "codex" && rawThinking && ["persistent", "ultra", "max"].includes(rawThinking) && /(?:^|\/)gpt-/i.test(base) && !levels.includes(rawThinking)) levels.push(rawThinking);
  const currentThinking =
    thinkingLevels && thinkingLevels.length > 0
      ? clampThinkingLevel(thinkingLevels, rawThinking, trimmed)
      : rawThinking;

  return {
    currentModel: base,
    ...(currentThinking ? { currentThinking } : {}),
    ...(thinkingLevels ? { thinkingLevels } : {}),
  };
}

/** Synthetic capabilities for the two in-memory demo relays only. Never use as live presets. */
export function demoCodexModels(): AgentModelOption[] {
  const six = ["low", "medium", "high", "xhigh", "max", "ultra"];
  const entry = (id: string, thinkingLevels: string[]): AgentModelOption => ({
    id, label: id, provider: "demo", reasoning: true, thinkingLevels, source: "catalog",
  });
  return [
    entry("gpt-6.3-astra", [...six, "persistent"]),
    entry("demo/gpt-6.3-astra", [...six, "persistent"]),
    entry("demo/gpt-6.3-astra-fast", six.slice(0, -1)),
    entry("gpt-6.2-astra", six),
  ];
}

const FALLBACK_MODEL_PRESETS: Record<string, readonly AgentModelOption[]> = {
  omp: [
    { id: "magpie/crosery/gpt-6.2-astra-fast", label: "GPT 6.2 Astra Fast", provider: "magpie", reasoning: true, source: "catalog" },
    { id: "magpie/crosery/gpt-6.2-sol-ultrafast", label: "GPT 6.2 Sol Ultrafast", provider: "magpie", reasoning: true, source: "catalog" },
    { id: "magpie/crosery/claude-opus-5", label: "Claude Opus 5", provider: "magpie", reasoning: true, source: "catalog" },
    { id: "magpie/crosery/claude-sonnet-5", label: "Claude Sonnet 5", provider: "magpie", reasoning: true, source: "catalog" },
    { id: "google/gemini-4-neon", label: "Gemini 4 Neon", provider: "google", reasoning: true, source: "catalog" },
  ],
  pi: [
    { id: "crosery/gpt-6.2-astra", label: "GPT-6.2 Astra", provider: "crosery", reasoning: true, source: "catalog" },
    { id: "crosery/claude-opus-5-5", label: "Claude Opus 5.5", provider: "crosery", reasoning: true, source: "catalog" },
    { id: "google/gemini-4-neon", label: "Gemini 4 Neon", provider: "google", reasoning: true, source: "catalog" },
    { id: "openrouter/free", label: "OpenRouter Free", provider: "openrouter", source: "catalog" },
  ],
  claude: [
    { id: "default", label: "Default", provider: "anthropic", source: "catalog" },
    { id: "opus", label: "Opus", provider: "anthropic", source: "catalog" },
    { id: "sonnet", label: "Sonnet", provider: "anthropic", source: "catalog" },
    { id: "haiku", label: "Haiku", provider: "anthropic", source: "catalog" },
    { id: "opusplan", label: "Opus Plan", provider: "anthropic", source: "catalog" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", provider: "anthropic", source: "catalog" },
    { id: "claude-sonnet-5", label: "Claude Sonnet 5", provider: "anthropic", source: "catalog" },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", provider: "anthropic", source: "catalog" },
  ],
  codex: [
    { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", provider: "openai", source: "catalog" },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", provider: "openai", source: "catalog" },
    { id: "gpt-6-astra", label: "GPT-6 Astra", provider: "openai", source: "catalog" },
  ],
  gemini: [
    { id: "gemini-3.5-pro", label: "Gemini 3.5 Pro", provider: "google", source: "catalog" },
    { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash High", provider: "google", source: "catalog" },
    { id: "gemini-4-neon", label: "Gemini 4 Neon", provider: "google", source: "catalog" },
  ],
  antigravity: [
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", provider: "google", source: "catalog" },
    { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", provider: "google", source: "catalog" },
    { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", provider: "google", source: "catalog" },
  ],
  opencode: [
    { id: "anthropic/claude-opus-5", label: "Claude Opus 5", provider: "anthropic", source: "catalog" },
    { id: "openai/gpt-6.2-astra", label: "GPT-6.2 Astra", provider: "openai", source: "catalog" },
    { id: "google/gemini-4-neon", label: "Gemini 4 Neon", provider: "google", source: "catalog" },
  ],
  dsh: [
    { id: "deepseek-chat", label: "DeepSeek Chat", provider: "deepseek", source: "catalog" },
    { id: "deepseek-reasoner", label: "DeepSeek Reasoner", provider: "deepseek", reasoning: true, source: "catalog" },
  ],
  hermes: [
    { id: "claude-opus-5", label: "Claude Opus 5", provider: "anthropic", source: "catalog" },
    { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", provider: "openai", source: "catalog" },
    { id: "gemini-4-neon", label: "Gemini 4 Neon", provider: "google", source: "catalog" },
  ],
  minimax: [
    { id: "minimax/MiniMax-M3.1-Flash-Preview", label: "MiniMax M3.1 Flash Preview", provider: "minimax", reasoning: true, source: "catalog" },
    { id: "minimax/MiniMax-M3", label: "MiniMax M3", provider: "minimax", reasoning: true, source: "catalog" },
    { id: "minimax/MiniMax-M2.5", label: "MiniMax M2.5", provider: "minimax", reasoning: true, source: "catalog" },
  ],
  mimocode: [
    { id: "mimo-v2.6-pro", label: "MiMo v2.6 Pro", provider: "xiaomi", reasoning: true, source: "catalog" },
    { id: "deepseek-v4.1-flash", label: "DeepSeek v4.1 Flash", provider: "deepseek", reasoning: true, source: "catalog" },
  ],
  kimi: [
    { id: "kimi-for-coding", label: "Kimi for Coding", provider: "moonshot", reasoning: true, source: "catalog" },
    { id: "kimi-k2-thinking", label: "Kimi K2 Thinking", provider: "moonshot", reasoning: true, source: "catalog" },
  ],
  grok: [
    { id: "grok-4", label: "Grok 4", provider: "xai", reasoning: true, source: "catalog" },
    { id: "grok-3", label: "Grok 3", provider: "xai", reasoning: true, source: "catalog" },
  ],
  qwen: [
    { id: "qwen3-coder-plus", label: "Qwen3 Coder Plus", provider: "qwen", reasoning: true, source: "catalog" },
  ],
  qoder: [
    { id: "qwen3-coder-plus", label: "Qwen3 Coder Plus", provider: "qwen", reasoning: true, source: "catalog" },
  ],
  zcode: [
    { id: "glm-4.5", label: "GLM-4.5", provider: "zhipu", reasoning: true, source: "catalog" },
  ],
};

/**
 * Synthesizes a client-side `AgentModelsResult` fallback when an older remote host returns
 * `unsupported` / `unknown method agent.models`, merging current model, peer models, and presets.
 */
export function synthesizeFallbackAgentModels(
  agent: Pick<Agent, "harness" | "model" | "thinkingLevel" | "isShell" | "source">,
  peerModels: readonly string[] = [],
  opts?: { hasReasoningEvents?: boolean; thinkingLevel?: string },
): AgentModelsResult {
  const canSwitch = !agent.isShell && (agent.source === "hc" || agent.source === "herdr");
  const reason = agent.isShell
    ? "普通终端不支持切换模型"
    : agent.source === "uniflo"
      ? "历史只读会话无法直接切换模型"
      : undefined;

  if (agent.isShell) {
    const clean = agent.model?.trim();
    return {
      harness: agent.harness,
      ...(clean ? { currentModel: clean } : {}),
      canSwitchThinking: false,
      canSwitch: false,
      ...(reason ? { reason } : {}),
      models: clean ? [{ id: clean, label: clean, source: "current" }] : [],
    };
  }

  const hNorm = normalizeSwitchHarness(agent.harness);
  const optThinking = opts?.thinkingLevel?.trim() || agent.thinkingLevel?.trim() || undefined;
  const safeAgentModel = sanitizePlausibleModelId(agent.model);
  const inferred = inferAgentModelAndThinking(agent.harness, safeAgentModel, {
    hasReasoningEvents: opts?.hasReasoningEvents,
    thinkingLevel: optThinking,
  });
  const models: AgentModelOption[] = [];
  const seen = new Set<string>();

  const push = (opt: AgentModelOption) => {
    const clean = opt.id.trim();
    const key = clean.toLowerCase();
    if (!key || seen.has(key) || models.length >= 200) return;
    seen.add(key);
    models.push({ ...opt, id: clean });
  };

  if (inferred.currentModel) {
    push({
      id: inferred.currentModel,
      label: inferred.currentModel,
      ...(inferred.thinkingLevels?.length
        ? { reasoning: true, thinkingLevels: inferred.thinkingLevels }
        : inferred.thinkingLevels
          ? { reasoning: false }
          : {}),
      source: "current",
    });
  }

  for (const rawPeer of peerModels) {
    const safePeer = sanitizePlausibleModelId(rawPeer);
    if (!safePeer) continue;
    const peerInf = inferAgentModelAndThinking(agent.harness, safePeer);
    if (!peerInf.currentModel) continue;
    push({
      id: peerInf.currentModel,
      label: peerInf.currentModel,
      ...(peerInf.thinkingLevels?.length
        ? { reasoning: true, thinkingLevels: peerInf.thinkingLevels }
        : peerInf.thinkingLevels
          ? { reasoning: false }
          : {}),
      source: "recent",
    });
  }

  const presets = ownGet(FALLBACK_MODEL_PRESETS, hNorm) ?? [];
  for (const preset of presets) {
    const levels = preset.thinkingLevels?.length
      ? [...preset.thinkingLevels]
      : inferModelThinkingLevels(agent.harness, preset.id, { reasoning: preset.reasoning });
    push({
      ...preset,
      ...(levels.length
        ? { reasoning: preset.reasoning ?? true, thinkingLevels: levels }
        : preset.reasoning === false || isNonReasoningModelName(preset.id)
          ? { reasoning: false }
          : {}),
    });
  }

  const resolvedLevels = resolveThinkingLevelsForModel(
    {
      harness: agent.harness,
      models,
      currentModel: inferred.currentModel,
      hasReasoningEvents: opts?.hasReasoningEvents,
    },
    inferred.currentModel,
  );
  const currentThinking = clampThinkingLevel(resolvedLevels, inferred.currentThinking ?? optThinking, agent.model);

  return {
    harness: agent.harness,
    ...(inferred.currentModel ? { currentModel: inferred.currentModel } : {}),
    ...(currentThinking ? { currentThinking } : {}),
    ...(resolvedLevels.length
      ? { thinkingLevels: resolvedLevels, canSwitchThinking: canSwitch, thinkingLabel: "思考等级" }
      : { canSwitchThinking: false }),
    canSwitch,
    ...(reason ? { reason } : {}),
    models,
  };
}

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;
const TERMINAL_PUA_RE = /[\uE000-\uF8FF\uFE0E\uFE0F\u200B-\u200D\uFEFF]|\p{Private_Use}/gu;
const TERMINAL_DECOR_ICONS_RE = /[\u2800-\u28FF\u25D0-\u25D3\u238B\u2B21\u2B22\u25C9\u25CF\u25CB\u25C6\u25C7\u25AA\u25AB]/g;
const TERMINAL_GAUGE_DELIM_RE = /[▶▸]|[\u2500-\u257F]+/g;

const TERMINAL_EFFORT_ALIASES: Record<string, string> = {
  off: "off",
  none: "none",
  minimal: "minimal",
  min: "minimal",
  light: "low",
  low: "low",
  lo: "low",
  medium: "medium",
  med: "medium",
  high: "high",
  hi: "high",
  xhigh: "xhigh",
  xhi: "xhigh",
  "extra high": "xhigh",
  "extra-high": "xhigh",
  max: "max",
  ultra: "ultra",
  persistent: "persistent",
  auto: "auto",
  default: "default",
  normal: "normal",
  fast: "fast",
  smart: "smart",
  rush: "rush",
};

const AGY_MODE_WORDS = new Set(["auto", "plan", "ask", "code", "agent", "build", "chat", "edit", "yolo"]);

function stripAnsiEscapes(raw: string): string {
  return raw
    .replace(/\r/g, "")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_RE, "");
}

function stripTerminalIcons(raw: string): string {
  return raw.replace(TERMINAL_PUA_RE, " ").replace(TERMINAL_DECOR_ICONS_RE, " ");
}

function parseTerminalEffortToken(raw: string, opts?: { allowAuto?: boolean }): string | undefined {
  let clean = stripTerminalIcons(raw)
    .replace(/^(?:thinking|effort|reasoning)\s*[:=]\s*/i, "")
    .trim();
  const paren = /^\(([^()]+)\)$/.exec(clean);
  if (paren?.[1]) clean = paren[1].trim();
  clean = clean.toLowerCase();
  if (!clean) return undefined;
  const mapped = ownGet(TERMINAL_EFFORT_ALIASES, clean);
  if (!mapped) return undefined;
  if (opts?.allowAuto === false && mapped === "auto") return undefined;
  return mapped;
}

function looseMatchKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function toModelSlug(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("/") && /^[a-z0-9._-]+(?:\/[a-z0-9._:-]+)+$/i.test(trimmed)) {
    return trimmed
      .toLowerCase()
      .split("/")
      .map((part) => part.replace(/[^a-z0-9.:_-]+/g, "-").replace(/^[.-]+|[.-]+$/g, ""))
      .filter(Boolean)
      .join("/");
  }
  return trimmed
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/\.-|-\./g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
}

function isNonModelStatusSegment(seg: string): boolean {
  const s = seg.trim();
  if (!s) return true;
  if (CJK_OR_FULLWIDTH_RE.test(s)) return true;
  if (NON_MODEL_STATUS_WORDS.has(s.toLowerCase())) return true;
  if (/^(?:~\/|\/|\.\/|\.\.\/|[a-z]:\\)/i.test(s)) return true;
  if (/^\([^()]+\)$/.test(s)) return true;
  if (/^\$[\d.,]+$/.test(s)) return true;
  if (/^\d+(?:\.\d+)?%(?:\s+(?:ctx|context(?:\s+left)?|left))?$/i.test(s)) return true;
  if (/^(?:ctx|context)\s+\d+(?:\.\d+)?%$/i.test(s)) return true;
  if (/^\d+(?:\.\d+)?[kmgt]?\s*\/\s*\d+(?:\.\d+)?[kmgt]?(?:\s*\([^)]*\))?$/i.test(s)) return true;
  if (/^\d+(?:\.\d+)?\s*(?:ms|s|m|h|d|tok|tokens|ctx|left|posts?|files?|tools?)\b/i.test(s)) return true;
  if (/^(?:\d+(?:\.\d+)?\s*[dhms])+$/i.test(s)) return true;
  if (/^\d+(?:\.\d+)?\s*[kmgt](?:\s*[×x]\s*\d+(?:\.\d+)?)?$/i.test(s)) return true;
  if (/^[×x]\s*\d+(?:\.\d+)?$/i.test(s)) return true;
  if (/^(?:π|omp|pi)$/i.test(s)) return true;
  if (/^(?:esc|tab|ctrl|shift|alt|enter)\b/i.test(s)) return true;
  return false;
}

function looksLikeModelDisplayOrId(seg: string): boolean {
  const s = seg.trim();
  if (!s || s.length > MAX_MODEL_DISPLAY_CHARS || isNonModelStatusSegment(s)) return false;
  if (CJK_OR_FULLWIDTH_RE.test(s) || PROSE_OR_CONTROL_PUNCT_RE.test(s)) return false;
  if (s.includes("@") || TERMINAL_SWARM_OR_TASK_CHROME_RE.test(s)) return false;
  if (MODEL_FILE_EXT_RE.test(s.replace(CONTEXT_TAG_SUFFIX_RE, ""))) return false;

  if (s.includes("/")) {
    if (!/^[a-z0-9._-]+(?:\/[a-z0-9._:-]+)+$/i.test(s)) return false;
    if (!isPlausibleModelId(s)) return false;
    const base = stripModelEffortSuffix(s).replace(CONTEXT_TAG_SUFFIX_RE, "");
    const parts = base.toLowerCase().split("/").filter(Boolean);
    const leaf = parts[parts.length - 1] ?? "";
    const first = parts[0] ?? "";
    return KNOWN_MODEL_FAMILY_RE.test(leaf) || KNOWN_MODEL_PROVIDER_PREFIXES.has(first);
  }

  const words = s.split(/\s+/).filter(Boolean);
  if (words.length > MAX_MODEL_DISPLAY_WORDS) return false;
  if (words.some((w) => MODEL_FILE_EXT_RE.test(w.replace(CONTEXT_TAG_SUFFIX_RE, "")))) return false;
  if (hasMixedHexCommitShaSegment(s)) return false;
  if (words.length === 1) {
    if (HC_TERM_WORKTREE_RE.test(s) || SWARM_WORKER_SLUG_RE.test(s) || ISSUE_PR_REF_RE.test(s)) return false;
    return KNOWN_MODEL_FAMILY_RE.test(s);
  }
  if (KNOWN_MODEL_FAMILY_START_RE.test(s)) return true;
  if (KNOWN_MODEL_PROVIDER_PREFIXES.has(words[0]!.toLowerCase())) {
    return KNOWN_MODEL_FAMILY_START_RE.test(words.slice(1).join(" "));
  }
  return false;
}

interface CatalogIndexedOption {
  readonly idx: number;
  readonly opt: AgentModelOption;
  readonly idLow: string;
  readonly providerLow: string | undefined;
  readonly idLoose: string;
  readonly leafLoose: string;
  readonly labelLow: string;
  readonly labelLoose: string;
}

interface CatalogMatchIndex {
  readonly length: number;
  readonly options: readonly (AgentModelOption | undefined)[];
  readonly ids: readonly (string | undefined)[];
  readonly labels: readonly (string | undefined)[];
  readonly providers: readonly (string | undefined)[];
  readonly byIdLow: Map<string, CatalogIndexedOption>;
  readonly byIdLoose: Map<string, CatalogIndexedOption>;
  readonly byLabelLow: Map<string, CatalogIndexedOption[]>;
  readonly byLabelLoose: Map<string, CatalogIndexedOption[]>;
  readonly byLeafLoose: Map<string, CatalogIndexedOption[]>;
  readonly byDashSuffix: Map<string, CatalogIndexedOption>;
}

const catalogMatchIndexCache = new WeakMap<readonly AgentModelOption[], CatalogMatchIndex>();

function isCatalogMatchIndexFresh(
  catalog: readonly AgentModelOption[],
  cached: CatalogMatchIndex,
): boolean {
  const len = catalog.length;
  if (cached.length !== len) return false;
  const opts = cached.options;
  const ids = cached.ids;
  const labels = cached.labels;
  const providers = cached.providers;
  for (let i = 0; i < len; i += 1) {
    const opt = catalog[i];
    if (opt !== opts[i]) return false;
    if (opt && (opt.id !== ids[i] || opt.label !== labels[i] || opt.provider !== providers[i])) {
      return false;
    }
  }
  return true;
}

function pushIndexedBucket(
  map: Map<string, CatalogIndexedOption[]>,
  key: string,
  entry: CatalogIndexedOption,
): void {
  const bucket = map.get(key);
  if (bucket) bucket.push(entry);
  else map.set(key, [entry]);
}

function addDashSuffixes(
  map: Map<string, CatalogIndexedOption>,
  key: string,
  entry: CatalogIndexedOption,
): void {
  let pos = key.indexOf("-");
  while (pos !== -1) {
    const suffix = key.slice(pos + 1);
    if (suffix.includes("-") && !map.has(suffix)) {
      map.set(suffix, entry);
    }
    pos = key.indexOf("-", pos + 1);
  }
}

function getCatalogMatchIndex(catalog: readonly AgentModelOption[]): CatalogMatchIndex {
  const cached = catalogMatchIndexCache.get(catalog);
  if (cached && isCatalogMatchIndexFresh(catalog, cached)) {
    return cached;
  }

  const len = catalog.length;
  const options = new Array<AgentModelOption | undefined>(len);
  const ids = new Array<string | undefined>(len);
  const labels = new Array<string | undefined>(len);
  const providers = new Array<string | undefined>(len);

  const byIdLow = new Map<string, CatalogIndexedOption>();
  const byIdLoose = new Map<string, CatalogIndexedOption>();
  const byLabelLow = new Map<string, CatalogIndexedOption[]>();
  const byLabelLoose = new Map<string, CatalogIndexedOption[]>();
  const byLeafLoose = new Map<string, CatalogIndexedOption[]>();
  const byDashSuffix = new Map<string, CatalogIndexedOption>();

  for (let idx = 0; idx < len; idx += 1) {
    const opt = catalog[idx];
    options[idx] = opt;
    if (!opt) continue;
    ids[idx] = opt.id;
    labels[idx] = opt.label;
    providers[idx] = opt.provider;
    const idLow = opt.id.toLowerCase();
    const idLeaf = idLow.split("/").pop() ?? idLow;
    const idLoose = looseMatchKey(opt.id);
    const leafLoose = looseMatchKey(idLeaf);
    const labelLow = opt.label.trim().toLowerCase();
    const labelLoose = looseMatchKey(opt.label);
    const entry: CatalogIndexedOption = {
      idx,
      opt,
      idLow,
      providerLow: opt.provider?.toLowerCase(),
      idLoose,
      leafLoose,
      labelLow,
      labelLoose,
    };

    if (!byIdLow.has(idLow)) byIdLow.set(idLow, entry);
    if (!byIdLoose.has(idLoose)) byIdLoose.set(idLoose, entry);
    pushIndexedBucket(byLabelLow, labelLow, entry);
    pushIndexedBucket(byLabelLoose, labelLoose, entry);
    pushIndexedBucket(byLeafLoose, leafLoose, entry);
    addDashSuffixes(byDashSuffix, leafLoose, entry);
    addDashSuffixes(byDashSuffix, labelLoose, entry);
  }

  const built: CatalogMatchIndex = {
    length: len,
    options,
    ids,
    labels,
    providers,
    byIdLow,
    byIdLoose,
    byLabelLow,
    byLabelLoose,
    byLeafLoose,
    byDashSuffix,
  };
  catalogMatchIndexCache.set(catalog, built);
  return built;
}

function matchesCatalogProvider(entry: CatalogIndexedOption, prov: string): boolean {
  return (
    entry.providerLow === prov ||
    entry.idLow.startsWith(`${prov}/`) ||
    entry.idLow.includes(`/${prov}/`)
  );
}

function pickEarlierIndexed(
  a: CatalogIndexedOption | undefined,
  b: CatalogIndexedOption | undefined,
): CatalogIndexedOption | undefined {
  if (!a) return b;
  if (!b) return a;
  return a.idx <= b.idx ? a : b;
}

function firstMatchingProv(
  entries: readonly CatalogIndexedOption[] | undefined,
  prov: string,
): CatalogIndexedOption | undefined {
  if (!entries) return undefined;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (matchesCatalogProvider(entry, prov)) return entry;
  }
  return undefined;
}

function matchCatalogOption(
  catalog: readonly AgentModelOption[] | undefined,
  displayOrId: string,
  opts?: { effort?: string; providerHint?: string },
): AgentModelOption | undefined {
  if (!catalog?.length) return undefined;
  const trimmed = displayOrId.trim();
  if (!trimmed) return undefined;

  const rawLow = trimmed.toLowerCase();
  const slug = toModelSlug(trimmed);
  const loose = looseMatchKey(trimmed);
  if (!loose) return undefined;

  const effort = opts?.effort?.trim().toLowerCase();
  const slugWithEffort = effort && slug && !slug.endsWith(`-${effort}`) ? `${slug}-${effort}` : "";
  const looseWithEffort = effort ? looseMatchKey(`${trimmed} ${effort}`) : "";
  const prov = opts?.providerHint?.trim().toLowerCase();

  const index = getCatalogMatchIndex(catalog);
  let matched: CatalogIndexedOption | undefined;

  if (slugWithEffort) {
    matched = index.byIdLow.get(slugWithEffort);
  }
  if (!matched) {
    matched = pickEarlierIndexed(
      index.byIdLow.get(rawLow),
      slug && slug !== rawLow ? index.byIdLow.get(slug) : undefined,
    );
  }
  if (!matched && prov) {
    matched = index.byIdLow.get(`${prov}/${slug}`);
  }
  if (!matched && looseWithEffort) {
    matched = index.byLabelLoose.get(looseWithEffort)?.[0];
  }
  if (!matched && prov) {
    matched = pickEarlierIndexed(
      firstMatchingProv(index.byLabelLow.get(rawLow), prov),
      firstMatchingProv(index.byLabelLoose.get(loose), prov),
    );
  }
  if (!matched && prov) {
    matched = pickEarlierIndexed(
      firstMatchingProv(index.byLeafLoose.get(loose), prov),
      looseWithEffort && looseWithEffort !== loose
        ? firstMatchingProv(index.byLeafLoose.get(looseWithEffort), prov)
        : undefined,
    );
  }
  if (!matched) {
    matched = pickEarlierIndexed(
      index.byLabelLow.get(rawLow)?.[0],
      index.byLabelLoose.get(loose)?.[0],
    );
  }
  if (!matched) {
    matched = pickEarlierIndexed(
      index.byLeafLoose.get(loose)?.[0],
      looseWithEffort && looseWithEffort !== loose
        ? index.byLeafLoose.get(looseWithEffort)?.[0]
        : undefined,
    );
  }
  if (!matched) {
    matched = pickEarlierIndexed(
      index.byIdLoose.get(loose),
      looseWithEffort && looseWithEffort !== loose ? index.byIdLoose.get(looseWithEffort) : undefined,
    );
  }
  if (!matched && loose.includes("-")) {
    matched = index.byDashSuffix.get(loose);
  }

  if (!matched) return undefined;
  const best = matched.opt;
  const targetId = effort ? ownGet(best.effortModelMap, effort) : undefined;
  if (typeof targetId === "string" && targetId) {
    return index.byIdLow.get(targetId.toLowerCase())?.opt ?? { ...best, id: targetId };
  }
  return best;
}

function splitStatusColumnsAndSegments(line: string): string[][] {
  const rawTrimmed = line.trim();
  if (!rawTrimmed) return [];
  const rawCols = rawTrimmed
    .split(/ {3,}|\t+/)
    .map((c) => c.trim())
    .filter(Boolean);
  return rawCols
    .map((col) => {
      const noIcons = stripTerminalIcons(col)
        .replace(TERMINAL_GAUGE_DELIM_RE, " | ")
        .replace(/\s+(?<!-)>\s+/g, " | ")
        .replace(/\s*([·•|])\s*/g, " $1 ")
        .replace(/\s+/g, " ")
        .trim();
      if (!noIcons) return [];
      return noIcons
        .split(/\s*[·•|]\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
    })
    .filter((segs) => segs.length > 0);
}

function parseAntigravityStatusLine(
  line: string,
  catalog?: readonly AgentModelOption[],
): { currentModel?: string; currentThinking?: string } | null {
  const rawTrimmed = line.trim();
  if (
    !rawTrimmed ||
    TERMINAL_PROSE_OR_BULLET_LINE_RE.test(rawTrimmed) ||
    TERMINAL_SWARM_OR_TASK_CHROME_RE.test(rawTrimmed)
  ) {
    return null;
  }

  for (const segs of splitStatusColumnsAndSegments(line)) {
    if (segs.length === 0) continue;
    let start = 0;
    while (start < segs.length && (AGY_MODE_WORDS.has(segs[start]!.toLowerCase()) || isNonModelStatusSegment(segs[start]!))) {
      start++;
    }
    const body = segs.slice(start);
    if (body.length === 0) continue;

    let effort: string | undefined;
    const nonEffort: string[] = [];
    for (let i = 0; i < body.length; i++) {
      const seg = body[i]!;
      const eff = i > 0 ? parseTerminalEffortToken(seg, { allowAuto: false }) : undefined;
      if (eff && !effort) {
        effort = eff;
      } else if (!isNonModelStatusSegment(seg)) {
        nonEffort.push(seg);
      }
    }

    if (nonEffort.length === 0) continue;

    const parsedCandidates = nonEffort.map((candidate) => {
      let display = candidate;
      let candEffort = effort;
      if (!candEffort) {
        const parenEff = /^(.+?)\s*\((minimal|min|low|medium|med|high|xhigh|xhi|max)\)$/i.exec(candidate);
        if (parenEff?.[1] && parenEff[2]) {
          const parsedEff = parseTerminalEffortToken(parenEff[2], { allowAuto: false });
          if (parsedEff) {
            display = parenEff[1].trim();
            candEffort = parsedEff;
          }
        }
      }
      return { display, effort: candEffort };
    });

    // Pass 1: exact catalog match across all non-effort segments (resilient to narrow/reordered branch/cwd columns).
    for (const { display, effort: candEffort } of parsedCandidates) {
      const catalogHit = matchCatalogOption(catalog, display, { effort: candEffort });
      if (catalogHit && isPlausibleModelId(catalogHit.id)) {
        const resolvedThinking = candEffort ?? extractModelExplicitEffort(catalogHit.id);
        return {
          currentModel: catalogHit.id,
          ...(resolvedThinking ? { currentThinking: resolvedThinking } : {}),
        };
      }
    }

    // Pass 2: strict model display/ID recognition across non-effort segments (never bypass when start > 0 or effort exists).
    for (const { display, effort: candEffort } of parsedCandidates) {
      if (!looksLikeModelDisplayOrId(display)) continue;
      const slug = toModelSlug(display);
      if (!slug) continue;
      const currentModel = candEffort && !slug.endsWith(`-${candEffort}`) ? `${slug}-${candEffort}` : slug;
      if (!isPlausibleModelId(currentModel)) continue;
      const resolvedThinking = candEffort ?? extractModelExplicitEffort(currentModel);
      return {
        currentModel,
        ...(resolvedThinking ? { currentThinking: resolvedThinking } : {}),
      };
    }
  }
  return null;
}

function parseOmpStatusLine(
  line: string,
  catalog?: readonly AgentModelOption[],
): { currentModel?: string; currentThinking?: string } | null {
  const rawTrimmed = line.trim();
  if (
    !rawTrimmed ||
    TERMINAL_PROSE_OR_BULLET_LINE_RE.test(rawTrimmed) ||
    TERMINAL_SWARM_OR_TASK_CHROME_RE.test(rawTrimmed)
  ) {
    return null;
  }

  for (const segs of splitStatusColumnsAndSegments(line)) {
    if (segs.length === 0) continue;

    let effort: string | undefined;
    const candidateIndices: number[] = [];

    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      const eff = i >= 1 ? parseTerminalEffortToken(seg, { allowAuto: true }) : undefined;
      if (eff && !effort) {
        effort = eff;
        continue;
      }
      if (isNonModelStatusSegment(seg)) {
        continue;
      }
      candidateIndices.push(i);
    }

    if (candidateIndices.length === 0) continue;

    const extractInlineEffort = (raw: string): { clean: string; effort?: string } => {
      const base = stripModelEffortSuffix(raw);
      if (base !== raw && raw.length > base.length + 1) {
        return { clean: base, effort: raw.slice(base.length + 1).toLowerCase() };
      }
      return { clean: raw };
    };

    const isProvToken = (s: string) => {
      const clean = s.trim();
      const low = clean.toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{1,23}$/i.test(clean) || clean.length > MAX_PROVIDER_TOKEN_CHARS) return false;
      if (
        NON_MODEL_STATUS_WORDS.has(low) ||
        AGY_MODE_WORDS.has(low) ||
        GIT_BRANCH_PREFIXES.has(low) ||
        ALWAYS_NON_MODEL_PATH_PREFIXES.has(low)
      ) {
        return false;
      }
      if (
        MODEL_FILE_EXT_RE.test(low) ||
        HC_TERM_WORKTREE_RE.test(low) ||
        ISSUE_PR_REF_RE.test(low) ||
        hasMixedHexCommitShaSegment(low) ||
        low.split("-").length > 3
      ) {
        return false;
      }
      return (
        !looksLikeModelDisplayOrId(clean) &&
        !parseTerminalEffortToken(clean, { allowAuto: true }) &&
        !isNonModelStatusSegment(clean)
      );
    };

    let bestCatalogHit: { opt: AgentModelOption; eff?: string } | undefined;
    for (const idx of candidateIndices) {
      const rawSeg = segs[idx]!;
      const { clean, effort: inlineEff } = extractInlineEffort(rawSeg);
      const adjPrev = idx > 0 ? segs[idx - 1]! : undefined;
      const adjNext = idx + 1 < segs.length ? segs[idx + 1]! : undefined;
      const provHint =
        adjNext && isProvToken(adjNext)
          ? adjNext
          : adjPrev && isProvToken(adjPrev)
            ? adjPrev
            : undefined;
      const hit = matchCatalogOption(catalog, clean, {
        effort: effort ?? inlineEff,
        providerHint: provHint,
      });
      if (hit && isPlausibleModelId(hit.id)) {
        bestCatalogHit = { opt: hit, eff: effort ?? inlineEff };
        break;
      }
    }

    if (bestCatalogHit) {
      const finalEff = bestCatalogHit.eff ?? extractModelExplicitEffort(bestCatalogHit.opt.id);
      return {
        currentModel: bestCatalogHit.opt.id,
        ...(finalEff ? { currentThinking: finalEff } : {}),
      };
    }

    for (const idx of candidateIndices) {
      const rawSeg = segs[idx]!;
      const { clean, effort: inlineEff } = extractInlineEffort(rawSeg);
      const finalEff = effort ?? inlineEff;
      if (!looksLikeModelDisplayOrId(clean)) {
        continue;
      }
      const slug = toModelSlug(clean);
      if (!slug || !isPlausibleModelId(slug)) continue;
      const adjNext = idx + 1 < segs.length ? segs[idx + 1]! : undefined;
      const adjPrev = idx > 0 ? segs[idx - 1]! : undefined;
      const provHint =
        adjNext && isProvToken(adjNext)
          ? adjNext.toLowerCase()
          : adjPrev && isProvToken(adjPrev)
            ? adjPrev.toLowerCase()
            : undefined;
      const currentModel = provHint && !slug.includes("/") ? `${provHint}/${slug}` : slug;
      if (!isPlausibleModelId(currentModel)) continue;
      return {
        currentModel,
        ...(finalEff ? { currentThinking: finalEff } : {}),
      };
    }
  }
  return null;
}

const KNOWN_NON_CLAUDE_MODEL_RE =
  /^(?:[a-z0-9._-]+\/){0,3}(?:deepseek|gpt|o[134](?:-(?:mini|pro|preview|high|medium|low|deep-research|\d{4}-\d{2}-\d{2})|$)|codex|gemini|gemma|qwen\d*|kimi|glm|minimax|mimo|grok|doubao|hunyuan|mistral|llama|stepfun|ernie|baichuan|sonar|nemotron|k3)(?:[-._/][a-z0-9._-]+)*$/i;
const DEEPSEEK_DISPLAY_LABEL_RE =
  /^deepseek[\s_-]+(chat|reasoner|r1|flash|coder|pro|v\d+(?:\.\d+)?(?:[\s_-]+[a-z0-9._-]+)*)$/i;

function normalizeClaudeBracketModel(
  inner: string,
  catalog?: readonly AgentModelOption[],
  opts?: { allowVendorModel?: boolean },
): { model?: string; effort?: string } {
  let clean = inner
    .replace(/\([^)]*(?:context|ctx|token|\d+(?:\.\d+)?\s*[kmg]\b)[^)]*\)/gi, "")
    .replace(/\[(?:\d+(?:\.\d+)?[kmg])\]/gi, "")
    .trim();
  if (!clean) return {};
  // Ignore file names like `1 CLAUDE.md` or prose/tool tags.
  if (/\.(?:md|json|ts|tsx|js|jsx|py|rs|txt|log)\b/i.test(clean)) return {};

  let effort: string | undefined;
  const parts = clean.split(/\s*[|·•]\s*/).map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const tailEff = parseTerminalEffortToken(parts[parts.length - 1]!, { allowAuto: true });
    if (tailEff) {
      effort = tailEff;
      clean = parts.slice(0, -1).join(" ").trim();
    }
  }

  const catalogHit = matchCatalogOption(catalog, clean, { effort });
  if (catalogHit) {
    return { model: catalogHit.id, ...(effort ? { effort } : {}) };
  }

  const famVer = /^(?:claude[\s-]+)?(opus|sonnet|haiku|fable)[\s-]+(\d+(?:[.-]\d+)?)$/i.exec(clean);
  if (famVer?.[1] && famVer[2]) {
    return {
      model: `claude-${famVer[1].toLowerCase()}-${famVer[2].replace(/\./g, "-")}`,
      ...(effort ? { effort } : {}),
    };
  }
  const famOnly = /^(?:claude[\s-]+)?(opus|sonnet|haiku)$/i.exec(clean);
  if (famOnly?.[1]) {
    return { model: famOnly[1].toLowerCase(), ...(effort ? { effort } : {}) };
  }
  if (/^claude-(?:[a-z]|\d+[-.]\d+-[a-z])[a-z0-9._-]*$/i.test(clean) && !/^claude-\d+$/i.test(clean)) {
    return { model: clean.toLowerCase(), ...(effort ? { effort } : {}) };
  }
  if (opts?.allowVendorModel) {
    if (KNOWN_NON_CLAUDE_MODEL_RE.test(clean) && isPlausibleModelId(clean)) {
      return { model: clean.toLowerCase(), ...(effort ? { effort } : {}) };
    }
    const dsLabel = DEEPSEEK_DISPLAY_LABEL_RE.exec(clean);
    if (dsLabel?.[1]) {
      const normalized = `deepseek-${dsLabel[1].trim().toLowerCase().replace(/[\s_]+/g, "-")}`;
      if (isPlausibleModelId(normalized)) {
        return { model: normalized, ...(effort ? { effort } : {}) };
      }
    }
  }
  return {};
}

function parseClaudeStatusLine(
  line: string,
  catalog?: readonly AgentModelOption[],
): { currentModel?: string; currentThinking?: string } | null {
  const rawTrimmed = line.trim();
  const cleanLine = stripTerminalIcons(line).replace(/\s+/g, " ").trim();
  if (!cleanLine) return null;

  // Skip pure subagent/tool completion lines (`✓ general-purpose [sonnet]: ...`, `◐ Bash: ...`, `Tokens 123`).
  if (/^(?:[✓✔✗✘◐◑◒◓⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●○•*+-]\s+|Tokens\s+\d)/i.test(rawTrimmed)) {
    return null;
  }
  // Strip compact HUD metadata segments (`1 CLAUDE.md`, `4 MCPs`, `2 钩子`, `general-purpose [sonnet]`)
  // instead of discarding the entire status line when `[Opus 5.5]` shares the same row.
  const strippedLine = cleanLine
    .replace(/\b\d+\s+(?:CLAUDE\.md|MCPs?)\b/gi, "")
    .replace(/\d+\s*钩子/g, "")
    .replace(/\bgeneral-purpose\s*\[[^\]]*\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!strippedLine || /^[\s|·•│─-]+$/.test(strippedLine)) {
    return null;
  }

  const extractLineEffort = (): string | undefined => {
    const labeled = /\b(?:effort|thinking)\s*[:=]\s*(minimal|min|low|lo|medium|med|high|hi|xhigh|xhi|max|auto)\b/i.exec(strippedLine);
    if (labeled?.[1]) return parseTerminalEffortToken(labeled[1], { allowAuto: true });
    const suffixEff = /\b(minimal|low|medium|high|xhigh|max)\s+effort\b/i.exec(strippedLine);
    if (suffixEff?.[1]) return parseTerminalEffortToken(suffixEff[1], { allowAuto: false });
    for (const segs of splitStatusColumnsAndSegments(strippedLine)) {
      if (segs.length < 2) continue;
      for (const seg of segs) {
        const eff = parseTerminalEffortToken(seg, { allowAuto: true });
        if (eff) return eff;
      }
    }
    return undefined;
  };

  for (const m of strippedLine.matchAll(/\[([^\[\]]{2,64})\]/g)) {
    const parsed = normalizeClaudeBracketModel(m[1]!, catalog, { allowVendorModel: true });
    if (parsed.model) {
      const eff = parsed.effort ?? extractLineEffort();
      return {
        currentModel: parsed.model,
        ...(eff ? { currentThinking: eff } : {}),
      };
    }
  }

  const hasCtxStatusBar = /(?:^|[·•|])\s*ctx\s+\d+%/i.test(strippedLine);

  for (const segs of splitStatusColumnsAndSegments(strippedLine)) {
    for (let idx = 0; idx < segs.length; idx += 1) {
      const seg = segs[idx]!;
      const hasContextTag = /\[(?:\d+(?:\.\d+)?[kmg])\]/i.test(seg);
      const segNoCtx = seg.replace(/\[(?:\d+(?:\.\d+)?[kmg])\]/gi, "").trim();
      if (/^claude-(?:[a-z]|\d+[-.]\d+-[a-z])[a-z0-9._-]*$/i.test(segNoCtx) && !/^claude-\d+$/i.test(segNoCtx)) {
        const hit = matchCatalogOption(catalog, segNoCtx);
        const eff = extractLineEffort() ?? extractModelExplicitEffort(hit?.id ?? segNoCtx);
        return {
          currentModel: hit?.id ?? segNoCtx.toLowerCase(),
          ...(eff ? { currentThinking: eff } : {}),
        };
      }
      if (segs.length >= 2) {
        const parsed = normalizeClaudeBracketModel(seg, catalog, { allowVendorModel: idx === 0 });
        if (parsed.model) {
          const eff = parsed.effort ?? extractLineEffort();
          return {
            currentModel: parsed.model,
            ...(eff ? { currentThinking: eff } : {}),
          };
        }
        // Custom gateway / proxy model on Claude Code's status bar (e.g. `gemini-4-argon[1m] · ctx 24%`,
        // `deepseek-chat · ctx 18%`, `deepseek-reasoner · ctx 42%`).
        // Require a catalog match, a `[1m]`/`[200k]` context tag, or a known vendor model prefix,
        // and reject git branches/worktrees/file paths (`t55x-ad5ea70b-tri-h5`, `dev/...`, `pr-123`).
        if (
          hasCtxStatusBar &&
          idx === 0 &&
          /^(?:[a-z0-9._-]+\/){0,3}[a-z][a-z0-9._:-]{2,80}$/i.test(segNoCtx) &&
          !/^(?:ctx|tokens?|mcp|bypass|shift|esc|tab|ctrl|alt)$/i.test(segNoCtx) &&
          isPlausibleModelId(segNoCtx)
        ) {
          const hit = matchCatalogOption(catalog, segNoCtx);
          const looksLikeVendorModel = hasContextTag || KNOWN_NON_CLAUDE_MODEL_RE.test(segNoCtx);
          if (hit || looksLikeVendorModel) {
            const eff = extractLineEffort() ?? extractModelExplicitEffort(hit?.id ?? segNoCtx);
            return {
              currentModel: hit?.id ?? segNoCtx,
              ...(eff ? { currentThinking: eff } : {}),
            };
          }
        }
      }
    }
  }

  return null;
}

/** Older hosts reported only `gpt-X.Y` for a spaced Codex display name. */
export function refinesCodexFamily(current?: string, observed?: string): boolean {
  return Boolean(current && observed && /^gpt-\d+(?:\.\d+)?$/i.test(current) &&
    observed.split("/").at(-1)?.toLowerCase().startsWith(`${current.toLowerCase()}-`));
}

function parseCodexOrGeminiStatusLine(
  hNorm: string,
  line: string,
  catalog?: readonly AgentModelOption[],
): { currentModel?: string; currentThinking?: string } | null {
  const cleanLine = stripTerminalIcons(line).replace(/\s+/g, " ").trim();
  if (!cleanLine) return null;

  if (hNorm === "codex") {
    // A bare GPT slug is its own model, even if a catalog contains just one
    // qualified sibling. A fuzzy leaf match cannot confirm its provider.
    const matchCodex = (raw: string, effort?: string) => {
      const slug = toModelSlug(raw);
      return /(?:^|\/)gpt-/i.test(slug)
        ? findModelOptionForModel(catalog, slug, { harness: "codex" })
        : matchCatalogOption(catalog, raw, { effort });
    };
    // Ignore composer prompt placeholders (`› Ask Codex to do anything`, `» Ask Codex...`) and warning banners.
    const rawTrim = line.trim();
    if (/^[›»>❯]\s/.test(rawTrim) || /\bAsk\s+Codex\b/i.test(cleanLine)) {
      return null;
    }
    // Codex prints `• Model changed to gpt-6.2-sol ultra` (also useful while the animated `U L T R A` banner hides the footer).
    const changed = /\bModel\s+changed\s+to\s+([a-z0-9._/-]+)(?:\s+(extra[\s-]+high|minimal|min|light|low|lo|medium|med|high|hi|xhigh|xhi|max|ultra|none|persistent))?/i.exec(
      cleanLine,
    );
    if (changed?.[1] && isPlausibleModelId(changed[1])) {
      const eff = changed[2] ? parseTerminalEffortToken(changed[2], { allowAuto: false }) : undefined;
      const hit = matchCodex(changed[1], eff);
      return {
        currentModel: hit?.id ?? changed[1].toLowerCase(),
        ...(eff ? { currentThinking: eff } : {}),
      };
    }
    // Real Codex status bar: `  GPT-6.1 Terra low · ~/work_file/herdr-pocket`
    // or `  GPT-6.2-Astra extra high · ~/...` or `  Claude Opus 5.5 high · ~/...`
    for (const segs of splitStatusColumnsAndSegments(line)) {
      const lead = segs[0]?.trim();
      if (!lead || isNonModelStatusSegment(lead)) continue;
      if (/^[›»>❯]\s/.test(lead) || /\bAsk\s+Codex\b/i.test(lead)) continue;
      // Only treat as Codex status line when followed by path/context/branch segment OR matches known model display.
      const hasFooterPeer = segs.length >= 2 && segs.slice(1).some((s) => isNonModelStatusSegment(s) || /^[\w./~-]+$/.test(s));
      // In GPT catalog labels “(Fast)” is a variant, not a parenthesized effort.
      const cleanLead = stripTerminalIcons(lead).replace(/\s+/g, " ").trim()
        .replace(/^(gpt-\d[\w. -]*?) \(fast\)(?= |$)/i, "$1 Fast");
      // A scoped Codex model is printed in two fields: `GPT-6.3 Astra · demo persistent`.
      // Only consume the adjacent field. A later path, title or catalog sibling is not a provider.
      if (/^gpt-\d[\w.-]*(?: [a-z0-9._-]+)*$/i.test(cleanLead) && segs[1]) {
        const scoped = /^([a-z0-9][\w.-]*(?:\/[a-z0-9][\w.-]*)*)\s+(.+)$/i.exec(segs[1]);
        const level = scoped && parseTerminalEffortToken(scoped[2]!, { allowAuto: false });
        if (scoped && level && !parseTerminalEffortToken(segs[1]) && !/ (?:low|medium|high|xhigh|max|ultra|persistent)$/i.test(cleanLead)) {
          const id = `${scoped[1]}/${toModelSlug(cleanLead)}`;
          return { currentModel: matchCodex(id, level)?.id ?? id, currentThinking: level };
        }
      }
      const tailEffMatch =
        /^(.+?)\s+(?:\(([^)]+)\)|(extra[\s-]+high|minimal|min|light|low|lo|medium|med|high|hi|xhigh|xhi|max|ultra|none|persistent))$/i.exec(
          cleanLead,
        );
      if (tailEffMatch?.[1]) {
        const display = tailEffMatch[1].trim();
        const eff = parseTerminalEffortToken(tailEffMatch[2] ?? tailEffMatch[3] ?? "", { allowAuto: false });
        if (eff && looksLikeModelDisplayOrId(display)) {
          const hit = matchCodex(display, eff);
          if (hit && isPlausibleModelId(hit.id)) {
            return { currentModel: hit.id, currentThinking: eff };
          }
          const slug = toModelSlug(display);
          if (isPlausibleModelId(slug)) {
            return { currentModel: slug, currentThinking: eff };
          }
        }
      }
      if (hasFooterPeer && looksLikeModelDisplayOrId(cleanLead)) {
        const hit = matchCodex(cleanLead);
        if (hit && isPlausibleModelId(hit.id)) return { currentModel: hit.id };
        if (/^gpt-\d[\w.-]*(?: [a-z0-9._-]+)*$/i.test(cleanLead)) return { currentModel: toModelSlug(cleanLead) };
      }
    }
    if (
      !CJK_OR_FULLWIDTH_RE.test(rawTrim) &&
      !TERMINAL_PROSE_OR_BULLET_LINE_RE.test(rawTrim) &&
      !TERMINAL_SWARM_OR_TASK_CHROME_RE.test(rawTrim)
    ) {
      const m =
        /(?<![a-z0-9._/-])((?:gpt-[a-z0-9._-]+|o[134](?:-(?:mini|pro|preview|high|medium|low|deep-research|\d{4}-\d{2}-\d{2})(?:-[a-z0-9._-]+)?)?|codex-[a-z0-9._-]+))(?![a-z0-9._/-])(?:\s*(?:\(([^)]+)\)|[·•|]?\s*(extra[\s-]+high|minimal|min|light|low|lo|medium|med|high|hi|xhigh|xhi|max|ultra|none|persistent)\b))?/i.exec(
          cleanLine,
        );
      if (m?.[1] && isPlausibleModelId(m[1])) {
        const rawId = m[1];
        const eff = parseTerminalEffortToken(m[2] ?? m[3] ?? "", { allowAuto: false }) ?? extractModelExplicitEffort(rawId);
        const hit = matchCodex(rawId, eff);
        return {
          currentModel: hit?.id ?? rawId.toLowerCase(),
          ...(eff ? { currentThinking: eff } : {}),
        };
      }
    }
  }

  if (hNorm === "gemini") {
    const rawTrim = line.trim();
    if (
      rawTrim &&
      !TERMINAL_PROSE_OR_BULLET_LINE_RE.test(rawTrim) &&
      !TERMINAL_SWARM_OR_TASK_CHROME_RE.test(rawTrim)
    ) {
      // Pass 1: structured multi-column / delimited segments (supports CJK workspace paths in sibling columns).
      for (const segs of splitStatusColumnsAndSegments(line)) {
        for (const seg of segs) {
          if (isNonModelStatusSegment(seg)) continue;
          let clean = seg;
          let eff: string | undefined;
          const parenEff = /^(.+?)\s*\((minimal|min|low|lo|medium|med|high|hi|xhigh|xhi|max)\)$/i.exec(seg);
          if (parenEff?.[1] && parenEff[2]) {
            const parsedEff = parseTerminalEffortToken(parenEff[2], { allowAuto: false });
            if (parsedEff) {
              clean = parenEff[1].trim();
              eff = parsedEff;
            }
          }
          if (/^(?:[a-z0-9._-]+\/)?gemini-[a-z0-9._-]+$/i.test(clean) && isPlausibleModelId(clean)) {
            if (!eff) {
              eff = extractModelExplicitEffort(clean);
            }
            if (!eff && segs.length >= 2) {
              for (const sibling of segs) {
                if (sibling === seg) continue;
                const e = parseTerminalEffortToken(sibling, { allowAuto: false });
                if (e) {
                  eff = e;
                  break;
                }
              }
            }
            const hit = matchCatalogOption(catalog, clean, { effort: eff });
            return {
              currentModel: hit?.id ?? clean.toLowerCase(),
              ...(eff ? { currentThinking: eff } : {}),
            };
          }
        }
      }
      // Pass 2: bare-line regex fallback for non-CJK status lines.
      if (!CJK_OR_FULLWIDTH_RE.test(rawTrim)) {
        const m = /(?<![a-z0-9._/-])(gemini-[a-z0-9._-]+)(?![a-z0-9._/-])/i.exec(cleanLine);
        if (m?.[1] && isPlausibleModelId(m[1])) {
          const rawId = m[1];
          let eff = extractModelExplicitEffort(rawId);
          if (!eff) {
            for (const segs of splitStatusColumnsAndSegments(line)) {
              if (segs.length < 2) continue;
              for (const seg of segs) {
                const e = parseTerminalEffortToken(seg, { allowAuto: false });
                if (e) {
                  eff = e;
                  break;
                }
              }
              if (eff) break;
            }
          }
          const hit = matchCatalogOption(catalog, rawId, { effort: eff });
          return {
            currentModel: hit?.id ?? rawId.toLowerCase(),
            ...(eff ? { currentThinking: eff } : {}),
          };
        }
      }
    }
  }

  return parseOmpStatusLine(line, catalog);
}

/**
 * Parses live model ID and thinking effort from the bottom ~16 non-empty lines of a terminal screen
 * (scanning bottom-up so the active status bar wins over stale scrollback).
 */
export function parseTerminalModelAndThinking(
  harness: string | null | undefined,
  screenText: string,
  catalog?: readonly AgentModelOption[],
): { currentModel?: string; currentThinking?: string } {
  if (!screenText) return {};
  const stripped = stripAnsiEscapes(screenText);
  const nonEmptyLines = stripped
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0 && !/^[\s─━═\-_|│┌┐└┘├┤┬┴┼╭╮╰╯]+$/.test(l.trim()))
    .slice(-16);

  if (nonEmptyLines.length === 0) return {};
  const hNorm = normalizeSwitchHarness(harness);

  let claudeStandaloneEffort: string | undefined;
  let claudeMatchedModel: string | undefined;
  let claudeMatchedEffort: string | undefined;

  for (let i = nonEmptyLines.length - 1; i >= 0; i--) {
    const line = nonEmptyLines[i]!;
    let parsed: { currentModel?: string; currentThinking?: string } | null = null;
    if (hNorm === "antigravity") {
      parsed = parseAntigravityStatusLine(line, catalog);
    } else if (hNorm === "omp" || hNorm === "pi") {
      parsed = parseOmpStatusLine(line, catalog);
    } else if (hNorm === "claude") {
      if (!claudeStandaloneEffort) {
        const effLine = /(?:^|\s)(?:[◉●○•]\s*)?(minimal|low|medium|high|xhigh|max)\s*[·•|]\s*\/effort\b/i.exec(line);
        if (effLine?.[1]) claudeStandaloneEffort = parseTerminalEffortToken(effLine[1], { allowAuto: false });
      }
      parsed = parseClaudeStatusLine(line, catalog);
      if (parsed?.currentModel && !claudeMatchedModel) {
        claudeMatchedModel = parsed.currentModel;
        claudeMatchedEffort = parsed.currentThinking;
      }
      if (claudeMatchedModel && (claudeMatchedEffort || claudeStandaloneEffort)) {
        return {
          currentModel: claudeMatchedModel,
          currentThinking: claudeMatchedEffort ?? claudeStandaloneEffort,
        };
      }
      continue;
    } else if (hNorm === "codex" || hNorm === "gemini") {
      parsed = parseCodexOrGeminiStatusLine(hNorm, line, catalog);
    } else if (hNorm === "dsh") {
      const dshSnap = parseDshTuiStatusLine(line);
      if (dshSnap.model || dshSnap.thinkingLevel) {
        const hit = dshSnap.model ? matchCatalogOption(catalog, dshSnap.model) : undefined;
        parsed = {
          ...(hit ? { currentModel: hit.id } : dshSnap.model ? { currentModel: dshSnap.model } : {}),
          ...(dshSnap.thinkingLevel ? { currentThinking: dshSnap.thinkingLevel } : {}),
        };
      }
      if (!parsed) parsed = parseOmpStatusLine(line, catalog);
    } else if (hNorm === "opencode") {
      // OpenCode footer renders e.g. `┃  Build · Claude Opus 5.5 Acme` or `Plan · gemini-4-argon`
      const ocLine = stripTerminalIcons(line).replace(/[┃│]/g, " ").replace(/\s+/g, " ").trim();
      const ocMatch = /^(?:Build|Plan|Ask|Agent)\s*[·•|]\s*(.+)$/i.exec(ocLine);
      if (ocMatch?.[1]) {
        const display = ocMatch[1].trim();
        let hit = matchCatalogOption(catalog, display);
        if (!hit && catalog?.length) {
          // OpenCode appends the provider display name after the model label (`<Model Label> <Provider>`).
          const tokens = display.split(/\s+/);
          for (let drop = 1; drop <= 2 && tokens.length - drop >= 1 && !hit; drop++) {
            hit = matchCatalogOption(catalog, tokens.slice(0, tokens.length - drop).join(" "));
          }
        }
        if (hit) {
          parsed = { currentModel: hit.id };
        } else if (looksLikeModelDisplayOrId(display)) {
          parsed = { currentModel: display };
        }
      }
      if (!parsed) parsed = parseOmpStatusLine(line, catalog);
    } else {
      parsed =
        parseClaudeStatusLine(line, catalog) ??
        parseAntigravityStatusLine(line, catalog) ??
        parseOmpStatusLine(line, catalog);
    }
    if (parsed?.currentModel && isPlausibleModelId(parsed.currentModel)) {
      return parsed;
    }
  }

  if (claudeMatchedModel) {
    return {
      currentModel: claudeMatchedModel,
      ...(claudeMatchedEffort ?? claudeStandaloneEffort
        ? { currentThinking: claudeMatchedEffort ?? claudeStandaloneEffort }
        : {}),
    };
  }

  return {};
}

/**
 * Merges live model and thinking effort parsed from `screenText` into an existing `AgentModelsResult`
 * when `currentModel` or `currentThinking` is still missing, updating `models` and `thinkingLevels`.
 */
export function applyTerminalModelFallback(
  base: AgentModelsResult,
  harness: string,
  screenText: string,
  opts?: { model?: string; thinkingLevel?: string; hasReasoningEvents?: boolean },
): AgentModelsResult {
  if (!screenText.trim()) return base;
  const models = Array.isArray(base.models) ? base.models : [];
  const effectiveHarness = base.harness || harness;
  const parsed = parseTerminalModelAndThinking(effectiveHarness, screenText, models);
  if (!parsed.currentModel && !parsed.currentThinking) return base;

  const curModel = sanitizePlausibleModelId(base.currentModel) ?? "";
  const parsedModel = sanitizePlausibleModelId(parsed.currentModel);
  const codex = normalizeSwitchHarness(effectiveHarness) === "codex";
  const refine = codex && !base.currentThinking && refinesCodexFamily(curModel, parsedModel);
  const rawResolvedModel = refine ? parsedModel : curModel || parsedModel;
  const matchedOpt = rawResolvedModel
    ? findModelOptionForModel(models, rawResolvedModel, {
        harness: effectiveHarness,
        modelRoles: base.modelRoles,
      })
    : undefined;
  const nextModel = matchedOpt?.id ?? rawResolvedModel;

  const nextModels = models.filter((m) => isPlausibleModelId(m.id));
  if (nextModel && !nextModels.some((m) => m.id.toLowerCase() === nextModel.toLowerCase())) {
    nextModels.unshift({ id: nextModel, label: nextModel, source: "current" });
  }

  const terminalThinking = !codex || sameModelId(parsedModel, nextModel) ? parsed.currentThinking : undefined;
  const nextLevels = resolveThinkingLevelsForModel(
    {
      ...base,
      harness: effectiveHarness,
      models: nextModels,
      currentModel: nextModel,
      currentThinking: base.currentThinking ?? terminalThinking,
      hasReasoningEvents: opts?.hasReasoningEvents,
    },
    nextModel,
  );
  const rawThinking =
    base.currentThinking?.trim().toLowerCase() ||
    terminalThinking ||
    (!codex || sameModelId(opts?.model, nextModel) ? opts?.thinkingLevel?.trim().toLowerCase() : undefined) ||
    extractModelExplicitEffort(nextModel);
  const nextThinking =
    nextLevels.length > 0 ? clampThinkingLevel(nextLevels, rawThinking, nextModel) : undefined;

  return {
    ...base,
    ...(nextModel ? { currentModel: nextModel } : {}),
    ...(nextThinking ? { currentThinking: nextThinking } : {}),
    ...(nextLevels.length > 0
      ? {
          thinkingLevels: nextLevels,
          canSwitchThinking: base.canSwitch,
          thinkingLabel: base.thinkingLabel || "思考等级",
        }
      : { thinkingLevels: undefined, canSwitchThinking: false }),
    models: nextModels,
  };
}
