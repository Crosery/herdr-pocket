/**
 * Streaming chat client for the text assistant. Five wire protocols:
 *   - openai: OpenAI Chat Completions (/chat/completions)
 *   - openai-responses: OpenAI Responses API (/responses, Codex)
 *   - anthropic: Anthropic Messages (/v1/messages)
 *   - gemini: Google Gemini native generateContent (/v1beta/models/...:streamGenerateContent?alt=sse)
 *   - ollama: Ollama native chat (/api/chat, NDJSON)
 * No SDK: the relay keeps its runtime dependency list at `ws` + `qrcode` only.
 */
import {
  isNonReasoningModelName,
  resolveHttpModelThinkingLevels,
  type ModelAuth,
  type ModelProtocol,
} from "@herdr-pocket/protocol";
import { HIGH_REASONING_EFFORT_TIERS } from "./adaptiveEffort.ts";
import { estimateTextTokens, isContextOverflowError } from "./contextHandoff.ts";
import {
  escapeTagPayload,
  type CompiledSystemPrompt,
} from "./promptCompiler.ts";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export interface Msg {
  role: "user" | "assistant";
  content: string | ContentBlock[];
  reasoning?: string;
}

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface LlmRequest {
  system: string;
  /** Optional compile-time separated static/dynamic prompt (preferred over regex splitting on wire). */
  compiledSystem?: CompiledSystemPrompt;
  /**
   * Controls where `compiledSystem.dynamic` lands on the wire:
   * - `"user_tail"` (default): appended after cached history on the last user message.
   * - `"system_block"`: appended as a second uncached block after Anthropic `cache_control`
   *   (or after byte-locked `0..N` `stable` on OpenAI/Gemini).
   */
  compiledDynamicPlacement?: "user_tail" | "system_block";
  messages: Msg[];
  tools: ToolDef[];
  /** Hint to disallow tool calls on the final synthesis turn while preserving tool declarations. */
  toolChoice?: "auto" | "none";
  /** Optional single-turn downward reasoning effort convergence for lightweight turns (preserves KV cache). */
  reasoningEffortOverride?: string;
  /** True when the turn matched the fail-closed lightweight classifier, letting each target pick its SSOT lowest safe effort. */
  adaptiveLightweightEffort?: boolean;
  /**
   * Deterministic prompt-cache routing key (constant within one handoff epoch, refreshed on handoff/reset).
   * Forwarded as `prompt_cache_key` on OpenAI Chat and Responses wire protocols.
   */
  promptCacheKey?: string;
  maxTokens?: number;
  signal?: AbortSignal;
  /** When true (after context handoff), stateful ACP bridges bypass session resume and open a fresh session. */
  forceNewSession?: boolean;
  /** Streamed text of the current answer, as it arrives. */
  onText?: (delta: string) => void;
  /** Called as reasoning/thinking deltas stream before text output. */
  onReasoning?: (delta?: string) => void;
}

export interface LlmFailoverInfo {
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
  reason: string;
}

export interface LlmUsage {
  /** Total input/prompt tokens processed (for Anthropic: uncached + cache_read + cache_creation). */
  inputTokens: number;
  /** Input tokens served from provider prompt / KV cache. */
  cachedTokens: number;
  /** Input tokens written into a new prompt cache entry (Anthropic `cache_creation_input_tokens`). */
  cacheCreationTokens: number;
  /** Output/completion tokens generated. */
  outputTokens: number;
  /** Prompt cache hit ratio percentage in `[0, 100]`, rounded to 1 decimal place. */
  cacheHitPct: number;
}

export interface LlmResult {
  content: ContentBlock[];
  stopReason: string | null;
  model: string;
  reasoning?: string;
  /** Parsed real token & KV-cache usage telemetry reported by upstream SSE/NDJSON stream. */
  usage?: LlmUsage;
  failover?: LlmFailoverInfo;
  /** Target's configured reasoning effort prior to any per-turn adaptive convergence. */
  configuredEffort?: string;
  /** Effective reasoning effort dispatched on the wire for this request. */
  effectiveEffort?: string;
}

export type Llm = (req: LlmRequest) => Promise<LlmResult>;

/** Structured chat request natively accepting branded `CompiledSystemPrompt` or legacy `string`. */
export type LlmChatRequest = Omit<LlmRequest, "system"> & {
  system: CompiledSystemPrompt | string;
};

/** High-level LLM client wrapper accepting `CompiledSystemPrompt | string` on `.chat()`. */
export interface LlmClient {
  chat(req: LlmChatRequest): Promise<LlmResult>;
  readonly raw: Llm;
}

export function isCompiledSystemPrompt(value: unknown): value is CompiledSystemPrompt {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as { stable?: unknown }).stable === "string",
  );
}

/** Creates an `LlmClient` whose `.chat()` accepts `CompiledSystemPrompt | string`. */
export function makeLlmClient(cfg: LlmConfig): LlmClient {
  const raw = makeLlm(cfg);
  return {
    raw,
    chat(req: LlmChatRequest): Promise<LlmResult> {
      if (isCompiledSystemPrompt(req.system)) {
        const compiled = req.system;
        return raw({
          ...req,
          system: compiled.dynamic ? `${compiled.stable}\n\n${compiled.dynamic}` : String(compiled.stable),
          compiledSystem: compiled,
          compiledDynamicPlacement: req.compiledDynamicPlacement ?? "system_block",
        });
      }
      return raw({ ...req, system: req.system });
    },
  };
}

export type Protocol = ModelProtocol;
export type AuthStyle = ModelAuth;

/** One model at one provider: an entry of the fallback list. */
export interface LlmTarget {
  /** Provider id, for logs and health (never the key). */
  provider: string;
  protocol: Protocol;
  /** Endpoint root URL. */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Default depends on protocol; nothing is sent without a key. */
  auth?: AuthStyle;
  headers?: Record<string, string>;
  /** OpenAI Chat protocol: `max_tokens` unless the vendor wants `max_completion_tokens`. */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  /** Optional reasoning/thinking effort level forwarded on the wire for reasoning-capable HTTP API models. */
  reasoningEffort?: string;
  /** Alias for `reasoningEffort` accepted for compatibility with `ModelRef.effort`. */
  effort?: string;
  /** Merged into every request body last, e.g. `{"thinking":{"type":"disabled"}}`. */
  extraBody?: Record<string, unknown>;
}

export interface LlmConfig {
  /** Tried in order: the next one is used when one fails or stays silent too long. */
  targets: LlmTarget[];
  /** No first token of the answer within this long: give up on that model. */
  firstByteMs?: number;
  totalMs?: number;
  /** Transport-layer circuit-breaker cooldown per normalized `baseUrl` (default `TRANSPORT_COOLDOWN_MS`). */
  transportCooldownMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Fallbacks and slow answers (never the key). */
  log?: (msg: string) => void;
}

const SLOW_MS = 8_000;
const QUOTA_COOLDOWN_MS = 5 * 60_000;
const NOT_FOUND_COOLDOWN_MS = 10 * 60_000;
/**
 * Transport-layer circuit-breaker cooldown (60s) scoped by normalized `baseUrl` (`origin + pathname`).
 * Prevents N models sharing one unreachable gateway from serially blocking 10s × N on `fetch failed`.
 */
export const TRANSPORT_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_ANSWER_TOKENS = 1200;

/**
 * Anthropic Messages prompt-caching minimum standalone system-block threshold (1,024 tokens,
 * aligned with Claude Sonnet/Opus prompt-caching floor). Standard slimmed assistant prompts
 * (~1,700+ tokens) cross this floor and emit structured `cache_control` text blocks, while
 * tiny 1-line custom/test system prompts remain plain strings for legacy gateway compatibility.
 */
export const ANTHROPIC_MIN_CACHEABLE_PROMPT_TOKENS = 1_024;
/** Anthropic ephemeral prompt-cache control marker (`5m` TTL). */
export const ANTHROPIC_EPHEMERAL_CACHE_CONTROL = { type: "ephemeral" } as const;
/** Prefix used for deterministic OpenAI Chat & Responses `prompt_cache_key` routing keys. */
export const OPENAI_PROMPT_CACHE_KEY_PREFIX = "hp-asst";
/** OpenAI recommended max length for `prompt_cache_key` (<= 64 characters). */
export const OPENAI_PROMPT_CACHE_KEY_MAX_CHARS = 64;
/** Section header attached to the tail of the last user message on the wire for stripped volatile context. */
export const WIRE_VOLATILE_CONTEXT_HEADER = "[本轮实时上下文]";

const WIRE_VOLATILE_STATUS_HEADING_RE = /^(?:# 现况[（(][^\n]*[）)]|# 本轮实时上下文)\s*$/;
const WIRE_VOLATILE_RECALLED_MEMORY_HEADER_RE = /^当前话题联想到的记忆：\s*$/;
const WIRE_MEMORY_SECTION_HEADING_RE = /^# 关于你我记着的事\s*$/;
const WIRE_MEMORY_BOUNDARY_LINE_RE = /^使用边界：/;
const WIRE_VOLATILE_ORIGIN_TAG_RE = /^\[(?:来源渠道|消息来源元数据)[：:]/;
const WIRE_VOLATILE_SENDER_DEVICE_TAG_RE = /^\[当前消息发送设备[：:]/;
const WIRE_VOLATILE_TIER2_DIRECTIVE_RE = /^-\s*\*\*本轮已检测到\s*Tier\s*2\s*紧急信号/;

const WIRE_COMPAT_HTTP_STATUS_RE = /\bHTTP\s+(?:400|422)\b/i;
const WIRE_COMPAT_PARAM_HINT_RE = /\b(?:cache_control|stream_options|include_usage|prompt_cache_key)\b/i;
const STREAM_OPTIONS_ERROR_HINT_RE = /\bstream_options\b|\binclude_usage\b/i;
const PROMPT_CACHE_KEY_ERROR_HINT_RE = /\bprompt_cache_key\b/i;
const EXPLICIT_EFFORT_KEYWORD_RE =
  /\b(?:reasoning_effort|reasoning\.effort|thinking_?level|thinking_?budget|thinkingConfig|output_config)\b|(?:reasoning|effort|thinking)[^\n]{0,48}(?:invalid|unsupported|not\s+supported|must\s+be|unknown|one\s+of|does\s+not\s+support)/i;

export interface WireSplitSystemResult {
  stableSystem: string;
  volatileContext: string;
}

/**
 * Deterministically separates byte-stable system instructions from per-minute / per-turn volatile
 * blocks (`# 现况（HH:MM 的快照）`, `当前话题联想到的记忆：`, `[来源渠道...]`, `[当前消息发送设备...]`,
 * and per-turn Tier 2 routing directives) strictly at the HTTP wire serialization boundary.
 * Internal `Llm` callbacks still receive the original `req.system` intact.
 */
export function splitWireStableSystemAndVolatileContext(system: string): WireSplitSystemResult {
  if (!system) return { stableSystem: "", volatileContext: "" };
  const lines = system.split("\n");
  const stableLines: string[] = [];
  const volatileChunks: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (WIRE_VOLATILE_STATUS_HEADING_RE.test(line)) {
      const chunk: string[] = [line];
      i += 1;
      while (
        i < lines.length &&
        !/^#{1,6}\s+/.test(lines[i]!) &&
        !WIRE_VOLATILE_ORIGIN_TAG_RE.test(lines[i]!.trim()) &&
        !WIRE_VOLATILE_SENDER_DEVICE_TAG_RE.test(lines[i]!.trim())
      ) {
        chunk.push(lines[i]!);
        i += 1;
      }
      const text = chunk.join("\n").trim();
      if (text) volatileChunks.push(text);
      // If stripping recalled memories leaves `# 关于你我记着的事` with zero stable core lines
      // immediately followed by `使用边界：...`, collapse that empty shell out of `stableSystem`
      // so turns with vs without ephemeral recall keep 100% byte-identical `stableSystem`.
      let lastNonEmptyIdx = stableLines.length - 1;
      while (lastNonEmptyIdx >= 0 && stableLines[lastNonEmptyIdx]!.trim() === "") {
        lastNonEmptyIdx -= 1;
      }
      if (
        lastNonEmptyIdx >= 0 &&
        WIRE_MEMORY_SECTION_HEADING_RE.test(stableLines[lastNonEmptyIdx]!) &&
        i < lines.length &&
        WIRE_MEMORY_BOUNDARY_LINE_RE.test(lines[i]!)
      ) {
        stableLines.splice(lastNonEmptyIdx);
        volatileChunks.push(lines[i]!.trim());
        i += 1;
      }
      continue;
    }

    if (WIRE_VOLATILE_RECALLED_MEMORY_HEADER_RE.test(line)) {
      const chunk: string[] = [line];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i]!;
        const nextTrimmed = nextLine.trim();
        if (
          WIRE_MEMORY_BOUNDARY_LINE_RE.test(nextLine) ||
          /^#{1,6}\s+/.test(nextLine) ||
          WIRE_VOLATILE_ORIGIN_TAG_RE.test(nextTrimmed) ||
          WIRE_VOLATILE_SENDER_DEVICE_TAG_RE.test(nextTrimmed) ||
          nextTrimmed === ""
        ) {
          break;
        }
        chunk.push(nextLine);
        i += 1;
      }
      const text = chunk.join("\n").trim();
      if (text) volatileChunks.push(text);
      // If stripping recalled memories leaves `# 关于你我记着的事` with zero stable core lines
      // immediately followed by `使用边界：...`, collapse that empty shell out of `stableSystem`
      // so turns with vs without ephemeral recall keep 100% byte-identical `stableSystem`.
      let lastNonEmptyIdx = stableLines.length - 1;
      while (lastNonEmptyIdx >= 0 && stableLines[lastNonEmptyIdx]!.trim() === "") {
        lastNonEmptyIdx -= 1;
      }
      if (
        lastNonEmptyIdx >= 0 &&
        WIRE_MEMORY_SECTION_HEADING_RE.test(stableLines[lastNonEmptyIdx]!) &&
        i < lines.length &&
        WIRE_MEMORY_BOUNDARY_LINE_RE.test(lines[i]!)
      ) {
        stableLines.splice(lastNonEmptyIdx);
        volatileChunks.push(lines[i]!.trim());
        i += 1;
      }
      continue;
    }

    if (
      WIRE_VOLATILE_ORIGIN_TAG_RE.test(trimmed) ||
      WIRE_VOLATILE_SENDER_DEVICE_TAG_RE.test(trimmed) ||
      WIRE_VOLATILE_TIER2_DIRECTIVE_RE.test(trimmed)
    ) {
      volatileChunks.push(line);
      i += 1;
      continue;
    }

    stableLines.push(line);
    i += 1;
  }

  if (volatileChunks.length === 0) {
    return { stableSystem: system, volatileContext: "" };
  }

  const stableSystem = stableLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const volatileContext = volatileChunks.join("\n\n").trim();
  return { stableSystem, volatileContext };
}

function hasMsgToolResultBlock(msg: Msg): boolean {
  return Array.isArray(msg.content) && msg.content.some((b) => b.type === "tool_result");
}

/**
 * Attaches stripped per-turn volatile context to the tail of the current turn's last user message
 * (after all cached history `[0..k-1]`), preferring the last non-tool-result user message so
 * multi-round tool loops within the same turn preserve 100% prefix match across rounds.
 */
export function injectVolatileContextIntoWireMessages(messages: readonly Msg[], volatileContext: string): Msg[] {
  const cleanVolatile = volatileContext.trim();
  if (!cleanVolatile) return [...messages];

  const out = [...messages];
  let targetIdx = -1;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i]!.role === "user" && !hasMsgToolResultBlock(out[i]!)) {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx < 0) {
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (out[i]!.role === "user") {
        targetIdx = i;
        break;
      }
    }
  }
  const blockText = `${WIRE_VOLATILE_CONTEXT_HEADER}\n${cleanVolatile}`;
  if (targetIdx < 0) {
    out.push({ role: "user", content: blockText });
    return out;
  }
  const target = out[targetIdx]!;
  if (typeof target.content === "string") {
    out[targetIdx] = {
      ...target,
      content: target.content ? `${target.content}\n\n${blockText}` : blockText,
    };
  } else {
    out[targetIdx] = {
      ...target,
      content: [...target.content, { type: "text", text: blockText }],
    };
  }
  return out;
}

/** Sorts tool definitions canonically by ASCII name so tool-declaration prefixes remain byte-identical. */
export function sortToolsDeterministically(tools: readonly ToolDef[]): ToolDef[] {
  if (tools.length <= 1) return [...tools];
  return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Formats a bounded deterministic `prompt_cache_key` for an assistant scope and handoff epoch. */
export function formatPromptCacheKey(scope: string, epoch: number): string {
  const cleanScope = scope
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "main";
  const safeEpoch = Number.isFinite(epoch) && epoch >= 0 ? Math.floor(epoch) : 0;
  const suffix = `:e${safeEpoch}`;
  const maxScopeLen = Math.max(4, OPENAI_PROMPT_CACHE_KEY_MAX_CHARS - OPENAI_PROMPT_CACHE_KEY_PREFIX.length - 1 - suffix.length);
  return `${OPENAI_PROMPT_CACHE_KEY_PREFIX}:${cleanScope.slice(0, maxScopeLen)}${suffix}`;
}

function sanitizePromptCacheKey(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, OPENAI_PROMPT_CACHE_KEY_MAX_CHARS);
}

function readNonNegInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
}

/** Builds a normalized `LlmUsage` summary with 1-decimal `cacheHitPct` in `[0, 100]`. */
export function buildLlmUsage(raw: {
  inputTokens?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  outputTokens?: number;
}): LlmUsage | undefined {
  const cached = Math.max(0, Math.round(raw.cachedTokens ?? 0));
  const creation = Math.max(0, Math.round(raw.cacheCreationTokens ?? 0));
  const output = Math.max(0, Math.round(raw.outputTokens ?? 0));
  const inputRaw = Math.max(0, Math.round(raw.inputTokens ?? 0));
  const input = Math.max(inputRaw, cached);
  if (input === 0 && cached === 0 && creation === 0 && output === 0) return undefined;
  const cacheHitPct =
    input > 0 ? Math.min(100, Math.max(0, Math.round((cached / input) * 1000) / 10)) : 0;
  return {
    inputTokens: input,
    cachedTokens: cached,
    cacheCreationTokens: creation,
    outputTokens: output,
    cacheHitPct,
  };
}

interface WireSerializeOptions {
  disableCacheControl?: boolean;
  disableStreamOptions?: boolean;
  disablePromptCacheKey?: boolean;
}

interface WireCapabilityMemory {
  noCacheControl: Set<string>;
  noStreamOptions: Set<string>;
  noPromptCacheKey: Set<string>;
}

function prepareWirePayloadInputs(req: LlmRequest): {
  stableSystem: string;
  dynamicSystemBlock: string;
  volatileContext: string;
  wireMessages: Msg[];
  sortedTools: ToolDef[];
  explicitCompiledBlock: boolean;
} {
  const sortedTools = sortToolsDeterministically(req.tools);
  if (req.compiledSystem) {
    const stableSystem = String(req.compiledSystem.stable);
    const dynamicRaw = req.compiledSystem.dynamic ? escapeTagPayload(String(req.compiledSystem.dynamic)) : "";
    if (req.compiledDynamicPlacement === "system_block") {
      return {
        stableSystem,
        dynamicSystemBlock: dynamicRaw,
        volatileContext: "",
        wireMessages: [...req.messages],
        sortedTools,
        explicitCompiledBlock: true,
      };
    }
    const wireMessages = injectVolatileContextIntoWireMessages(req.messages, dynamicRaw);
    return {
      stableSystem,
      dynamicSystemBlock: "",
      volatileContext: dynamicRaw,
      wireMessages,
      sortedTools,
      explicitCompiledBlock: false,
    };
  }
  const { stableSystem, volatileContext } = splitWireStableSystemAndVolatileContext(req.system);
  const wireMessages = injectVolatileContextIntoWireMessages(req.messages, volatileContext);
  return {
    stableSystem,
    dynamicSystemBlock: "",
    volatileContext,
    wireMessages,
    sortedTools,
    explicitCompiledBlock: false,
  };
}

/** Canonical reasoning effort tokens recognized across HTTP LLM wire protocols. */
const VALID_WIRE_EFFORT_VALUES = new Set([
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

/** Anthropic Messages API thinking token budgets per effort tier (minimum 1024 per API spec). */
const ANTHROPIC_THINKING_BUDGET_TOKENS: Readonly<Record<string, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 6144,
  high: 12288,
  xhigh: 20480,
  max: 32768,
};

/** Google Gemini 2.5 thinking token budgets per effort tier. */
const GEMINI_THINKING_BUDGET_TOKENS: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  minimal: 512,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 24576,
};

/** Google Gemini 3/4 `thinkingConfig.thinkingLevel` enum mapping. */
const GEMINI_THINKING_LEVELS: Readonly<Record<string, string>> = {
  minimal: "MINIMAL",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  xhigh: "HIGH",
  max: "HIGH",
};

const OPENAI_NATIVE_MODEL_LEAF_RE = /^(?:gpt-|o[134](?:$|-)|(?:.*-)?codex)/i;
const OPENAI_EXPLICIT_MINIMAL_LEAF_RE = /^gpt-5(?:-(?:mini|nano|chat))?(?:$|-\d{4}-\d{2}-\d{2}$)/i;
const OPENAI_XHIGH_CAPABLE_LEAF_RE = /^(?:gpt-(?:5\.[2-9]\d*|6(?:\.\d+)?)|(?:.*-)?codex)(?:$|[-_.@])/i;
/** Claude 4.7+ / 5.x native models use adaptive thinking (`thinking: { type: "adaptive" }` + `output_config.effort`, no `budget_tokens`). */
const ANTHROPIC_ADAPTIVE_LEAF_RE = /^claude-(?:(?:opus|sonnet|haiku|fable)-)?(?:4[-.][789]|5(?:[-.]\d+)?)(?:$|[-_@[])/i;
/** Claude 4.5 / 4.6 native models accept `output_config.effort` alongside `thinking.budget_tokens`. */
const ANTHROPIC_OUTPUT_CONFIG_LEAF_RE = /^claude-(?:(?:opus|sonnet|haiku|fable)-)?4[-.][56](?:$|[-_@[])/i;
const ANTHROPIC_XHIGH_CAPABLE_LEAF_RE = ANTHROPIC_ADAPTIVE_LEAF_RE;
const GEMINI_LEVEL_API_LEAF_RE = /^gemini-(?:[3-9]|helium)/i;
/** Only Gemini 3 Flash accepts `thinkingLevel: "MINIMAL"`; Gemini 3 Pro and Gemini 4 start at `"LOW"`. */
const GEMINI_MINIMAL_LEVEL_LEAF_RE = /^gemini-3(?:\.\d+)?-flash(?:$|[-_.@])/i;

/** Monotonic effort rank for strict downward-only adaptive convergence. */
const WIRE_EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

const EFFORT_UNSUPPORTED_HTTP_STATUS_RE = /\bHTTP\s+(?:400|422)\b/i;
const EFFORT_UNSUPPORTED_DETAIL_RE =
  /\b(?:reasoning_effort|reasoning\.effort|thinking_?level|thinking_?budget|thinkingConfig|output_config|unsupported_value|invalid_value)\b|(?:reasoning|effort|thinking)[^\n]{0,48}(?:invalid|unsupported|not\s+supported|must\s+be|unknown|one\s+of|does\s+not\s+support)/i;

/**
 * Resolves the lowest safe lightweight reasoning effort accepted by `(protocol, model)`
 * against the shared `modelsMeta.ts` SSOT (`resolveHttpModelThinkingLevels`):
 * - OpenAI / OpenAI Responses / custom gateways default to `"low"` (matching `gpt-6.1-terra`,
 *   `gpt-5.4`, `gpt-5.2`, `o3`, `codex`, `deepseek-*`, `qwen3`, `glm-*`, `kimi-*`, `mimo-*`, `grok-*`);
 *   `"minimal"` is emitted only for models explicitly declaring `"minimal"` support
 *   (`gemini-2.5-*`, `gemini-3*-flash`, `gpt-oss-*-minimal`, or exact `gpt-5` / `gpt-5-mini` / `gpt-5-nano`).
 * - Anthropic & Ollama always use `"low"` so wire payload and telemetry `effectiveEffort` match 1:1.
 */
export function resolveProtocolLightweightEffort(protocol: Protocol, model: string): "minimal" | "low" {
  const leaf = modelLeafLower(model);
  if (protocol === "anthropic" || protocol === "ollama") {
    return "low";
  }
  const ssotLevels = resolveHttpModelThinkingLevels({ modelId: model, protocol });
  if (protocol === "gemini") {
    return ssotLevels.includes("minimal") ? "minimal" : "low";
  }
  if (ssotLevels.includes("minimal") || OPENAI_EXPLICIT_MINIMAL_LEAF_RE.test(leaf)) {
    return "minimal";
  }
  return "low";
}

function modelLeafLower(model: string): string {
  const clean = model.trim().replace(/^custom-local:/i, "");
  const slash = clean.lastIndexOf("/");
  return (slash >= 0 ? clean.slice(slash + 1) : clean).toLowerCase();
}

/**
 * Resolves the normalized wire reasoning effort for a target, returning `undefined` when
 * unset, `"auto"`/`"default"`, invalid, or targeting an explicitly non-reasoning model.
 */
export function resolveWireReasoningEffort(t: Pick<LlmTarget, "model" | "reasoningEffort" | "effort">): string | undefined {
  const raw = (t.reasoningEffort ?? t.effort ?? "").trim().toLowerCase();
  if (!raw || raw === "auto" || raw === "default") return undefined;
  if (!VALID_WIRE_EFFORT_VALUES.has(raw)) return undefined;
  if (isNonReasoningModelName(t.model)) return undefined;
  return raw;
}

/**
 * Resolves the effective wire reasoning effort for one request, applying an optional
 * single-turn downward convergence ONLY when the target is configured at a high tier
 * (`high` / `xhigh` / `max` / `ultra`) and the override is strictly lower.
 */
export function resolveEffectiveWireReasoningEffort(
  t: Pick<LlmTarget, "model" | "protocol" | "reasoningEffort" | "effort">,
  override?: string,
  adaptiveLightweight?: boolean,
): { configuredEffort?: string; effectiveEffort?: string } {
  const configured = resolveWireReasoningEffort(t);
  if (!configured) return {};
  const requestedOverride = (override ?? "").trim().toLowerCase();
  const targetOverride = adaptiveLightweight
    ? resolveProtocolLightweightEffort(t.protocol, t.model)
    : requestedOverride;
  let chosen = configured;
  if (
    targetOverride &&
    VALID_WIRE_EFFORT_VALUES.has(targetOverride) &&
    HIGH_REASONING_EFFORT_TIERS.has(configured) &&
    (WIRE_EFFORT_RANK[targetOverride] ?? 99) < (WIRE_EFFORT_RANK[configured] ?? 0)
  ) {
    chosen = targetOverride;
  }
  return {
    configuredEffort: configured,
    effectiveEffort: normalizeProtocolWireEffort(t.protocol, t.model, chosen),
  };
}

function normalizeProtocolWireEffort(protocol: Protocol, model: string, effort: string): string {
  const leaf = modelLeafLower(model);
  if (protocol === "openai" || protocol === "openai-responses") {
    return normalizeOpenAiWireEffort(effort, model, protocol);
  }
  if (protocol === "anthropic") {
    // Anthropic wire API has no "minimal" effort tier (`output_config.effort` starts at `"low"`),
    // so normalizing `"minimal"` -> `"low"` keeps wire payload and `effectiveEffort` telemetry 1:1.
    if (effort === "minimal") return "low";
    if (effort === "ultra") return "max";
    if (effort === "xhigh" && !ANTHROPIC_XHIGH_CAPABLE_LEAF_RE.test(leaf)) return "max";
    return effort;
  }
  if (protocol === "gemini") {
    if (effort === "minimal" && GEMINI_LEVEL_API_LEAF_RE.test(leaf) && !GEMINI_MINIMAL_LEVEL_LEAF_RE.test(leaf)) {
      return "low";
    }
    return effort;
  }
  if (protocol === "ollama") {
    if (effort === "minimal") return "low";
    return effort;
  }
  return effort;
}

function normalizeOpenAiWireEffort(effort: string, model: string, protocol: Protocol = "openai"): string {
  if (effort === "off") return "none";
  const leaf = modelLeafLower(model);
  if (effort === "minimal" && resolveProtocolLightweightEffort(protocol, model) !== "minimal") {
    return "low";
  }
  if (OPENAI_NATIVE_MODEL_LEAF_RE.test(leaf)) {
    if (effort === "max" || effort === "ultra") {
      return OPENAI_XHIGH_CAPABLE_LEAF_RE.test(leaf) ? "xhigh" : "high";
    }
    return effort;
  }
  if (effort === "ultra") return "max";
  return effort;
}
const QUOTA_ERROR_RE = /\b429\b|quota exhausted|insufficient_quota|weekly limit|FreeUsageLimitError|rate[ _-]?limit/i;
const MODEL_NOT_FOUND_RE = /\bHTTP\s+404\b|knows no model|model_not_found|model[^\n]{0,40}does not exist|unknown model/i;
const TRANSPORT_FAILURE_RE =
  /\bfetch failed\b|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_[A-Z_]+|socket hang up|getaddrinfo|network\s*(?:error|unreachable)/i;
const ANY_HTTP_STATUS_RE = /\bHTTP\s+\d{3}\b/i;
const GATEWAY_UNAVAILABLE_STATUS_RE = /\bHTTP\s+(?:502|503|504)\b/i;
const GATEWAY_UNAVAILABLE_PHRASE_RE =
  /\brelay_unavailable\b|\bbad gateway\b|\bservice unavailable\b|\bgateway timeout\b/i;
const VISION_UNSUPPORTED_RE = /\b400\b|\b422\b/i;

function isGatewayOrTransportText(text: string): boolean {
  if (!text) return false;
  // When an explicit HTTP status code is present, ONLY 502/503/504 qualify as origin gateway outages;
  // 400/401/403/404/429/500 whose response body mentions "service unavailable" stay per-model isolated.
  if (ANY_HTTP_STATUS_RE.test(text)) {
    return GATEWAY_UNAVAILABLE_STATUS_RE.test(text);
  }
  return GATEWAY_UNAVAILABLE_PHRASE_RE.test(text) || TRANSPORT_FAILURE_RE.test(text);
}

/** Normalizes an endpoint root URL to its canonical origin (`scheme://host[:port]`) for transport circuit-breaker scoping so dead proxy paths (`/v1` vs `/`) share one breaker. */
export function normalizeTransportBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    return u.origin.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

/** Detects network/transport-layer and gateway-unavailable (502/503/504) failures while keeping per-model HTTP errors (400/401/403/404/429/500) isolated. */
export function isTransportFailureError(err: unknown, aborted?: boolean): boolean {
  if (aborted) return false;
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur !== null && cur !== undefined; depth++) {
    if (typeof cur === "string") {
      if (isGatewayOrTransportText(cur)) return true;
      break;
    }
    if (typeof cur === "object") {
      const rec = cur as { message?: unknown; code?: unknown; name?: unknown; cause?: unknown };
      const parts = [rec.message, rec.code, rec.name]
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .join(" ");
      if (parts && isGatewayOrTransportText(parts)) {
        return true;
      }
      cur = rec.cause;
      continue;
    }
    break;
  }
  return false;
}
const VISION_UNSUPPORTED_DETAIL_RE = /image_url|input_image|inlineData|vision|multimodal|image.*not\s+support|unsupported.*image|does not support image/i;

function hasImageBlocks(messages: Msg[]): boolean {
  return messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "image"));
}

function stripImageBlocks(messages: Msg[]): Msg[] {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    const next: ContentBlock[] = m.content.map((b) =>
      b.type === "image" ? { type: "text", text: `[当前模型不支持图片输入，已省略 ${b.mimeType || "image"} 截图，请依据文字状态继续]` } : b,
    );
    return { ...m, content: next };
  });
}

export class LlmError extends Error {}

function summarizeHttpFailoverReason(errMsg: string): string {
  if (QUOTA_ERROR_RE.test(errMsg)) return "主模型额度不足或限流";
  if (MODEL_NOT_FOUND_RE.test(errMsg)) return "主模型不可用";
  if (
    GATEWAY_UNAVAILABLE_STATUS_RE.test(errMsg) ||
    (!ANY_HTTP_STATUS_RE.test(errMsg) && GATEWAY_UNAVAILABLE_PHRASE_RE.test(errMsg))
  ) {
    return "主模型网关暂不可用";
  }
  if (TRANSPORT_FAILURE_RE.test(errMsg)) return "主模型网络不可达";
  if (/timeout|timed out|first byte|abort/i.test(errMsg)) return "主模型响应超时";
  return "主模型暂时不可用";
}

export function makeLlm(cfg: LlmConfig): Llm {
  const cooldownUntil = new Map<string, number>();
  const transportCooldownUntil = new Map<string, number>();
  const wireCaps: WireCapabilityMemory = {
    noCacheControl: new Set<string>(),
    noStreamOptions: new Set<string>(),
    noPromptCacheKey: new Set<string>(),
  };
  const transportCooldownMs =
    typeof cfg.transportCooldownMs === "number" && Number.isFinite(cfg.transportCooldownMs) && cfg.transportCooldownMs >= 0
      ? cfg.transportCooldownMs
      : TRANSPORT_COOLDOWN_MS;
  const clock = cfg.now ?? Date.now;
  return async (req) => {
    const now = clock();
    const primaryTarget = cfg.targets[0];
    const primaryKey = primaryTarget
      ? `${primaryTarget.provider}\0${primaryTarget.model}\0${primaryTarget.baseUrl}`
      : "";
    const active: LlmTarget[] = [];
    const cooled: LlmTarget[] = [];
    for (const t of cfg.targets) {
      const k = `${t.provider}\0${t.model}\0${t.baseUrl}`;
      const baseKey = normalizeTransportBaseUrl(t.baseUrl);
      const modelCooled = (cooldownUntil.get(k) ?? 0) > now;
      const transportCooled = Boolean(baseKey && (transportCooldownUntil.get(baseKey) ?? 0) > now);
      if (modelCooled || transportCooled) cooled.push(t);
      else active.push(t);
    }
    // When all targets are cooling, probe at most 1 model per transport-cooled baseUrl
    // so N models sharing one dead gateway never trigger N serial network timeouts.
    const dedupedCooled: LlmTarget[] = [];
    const seenCooledTransportBase = new Set<string>();
    for (const t of cooled) {
      const baseKey = normalizeTransportBaseUrl(t.baseUrl);
      const isTransportCooled = Boolean(baseKey && (transportCooldownUntil.get(baseKey) ?? 0) > now);
      if (isTransportCooled) {
        if (seenCooledTransportBase.has(baseKey)) continue;
        seenCooledTransportBase.add(baseKey);
      }
      dedupedCooled.push(t);
    }
    const ordered = active.length ? [...active, ...dedupedCooled] : dedupedCooled;
    const failedTransportBasesThisTurn = new Set<string>();
    let last: unknown;
    let firstFailureReason = "";
    for (const t of ordered) {
      if (req.signal?.aborted) throw new LlmError("cancelled");
      const baseKey = normalizeTransportBaseUrl(t.baseUrl);
      if (baseKey && failedTransportBasesThisTurn.has(baseKey)) {
        continue;
      }
      const t0 = clock();
      const key = `${t.provider}\0${t.model}\0${t.baseUrl}`;
      const label = `${t.provider}:${t.model}`;
      try {
        let r: LlmResult;
        try {
          r = await onceWithEffortFallback(t, cfg, req, label, wireCaps);
        } catch (firstErr) {
          const firstMsg = (firstErr as Error).message ?? "";
          if (
            !req.signal?.aborted &&
            hasImageBlocks(req.messages) &&
            VISION_UNSUPPORTED_RE.test(firstMsg) &&
            VISION_UNSUPPORTED_DETAIL_RE.test(firstMsg)
          ) {
            cfg.log?.(`${label} rejected image blocks; retrying text-only`);
            r = await onceWithEffortFallback(t, cfg, { ...req, messages: stripImageBlocks(req.messages) }, label, wireCaps);
          } else {
            throw firstErr;
          }
        }
        cooldownUntil.delete(key);
        if (baseKey) transportCooldownUntil.delete(baseKey);
        const ms = clock() - t0;
        if (ms > SLOW_MS) cfg.log?.(`${label} slow: ${ms}ms`);
        if (primaryTarget && key !== primaryKey) {
          return {
            ...r,
            failover: {
              fromProvider: primaryTarget.provider,
              fromModel: primaryTarget.model,
              toProvider: t.provider,
              toModel: t.model,
              reason: firstFailureReason || "主模型额度冷却中",
            },
          };
        }
        return r;
      } catch (e) {
        last = e;
        if (req.signal?.aborted) throw e;
        const msg = (e as Error).message ?? String(e ?? "");
        if (!firstFailureReason) {
          firstFailureReason = summarizeHttpFailoverReason(msg);
        }
        if (isTransportFailureError(e, req.signal?.aborted)) {
          if (baseKey) {
            failedTransportBasesThisTurn.add(baseKey);
            if (transportCooldownMs > 0) {
              transportCooldownUntil.set(baseKey, clock() + transportCooldownMs);
            }
          }
          cfg.log?.(
            `${label} failed (transport cooldown ${Math.round(transportCooldownMs / 1000)}s) after ${clock() - t0}ms: ${msg.slice(0, 200)}`,
          );
        } else if (QUOTA_ERROR_RE.test(msg)) {
          cooldownUntil.set(key, clock() + QUOTA_COOLDOWN_MS);
          cfg.log?.(`${label} failed (cooldown 5m) after ${clock() - t0}ms: ${msg.slice(0, 200)}`);
        } else if (MODEL_NOT_FOUND_RE.test(msg)) {
          cooldownUntil.set(key, clock() + NOT_FOUND_COOLDOWN_MS);
          cfg.log?.(`${label} failed (404 model cooldown 10m) after ${clock() - t0}ms: ${msg.slice(0, 200)}`);
        } else {
          cfg.log?.(`${label} failed after ${clock() - t0}ms: ${msg.slice(0, 200)}`);
        }
      }
    }
    throw last instanceof Error ? last : new LlmError("model unavailable");
  };
}

/** One short request to one model: does it answer, and how fast (first word, whole answer). */
export async function testModel(t: LlmTarget, signal?: AbortSignal): Promise<{ ok: boolean; firstMs?: number; totalMs?: number; reply?: string; error?: string }> {
  const t0 = Date.now();
  let first = 0;
  // Connectivity probes use a tiny 256-token budget; omit reasoningEffort so high/xhigh thinking
  // does not exhaust the probe token cap and produce false "empty answer (hit max_tokens)" errors.
  const probeTarget: LlmTarget = { ...t, reasoningEffort: undefined, effort: undefined };
  try {
    const r = await once(probeTarget, { targets: [probeTarget], firstByteMs: 20_000, totalMs: 30_000 }, {
      system: "你在接受连通测试。只回一个字。",
      messages: [{ role: "user", content: "回一个字：好" }],
      tools: [],
      maxTokens: 256,
      signal,
      onText: () => (first ||= Date.now() - t0),
    });
    const reply = r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
    return { ok: true, firstMs: first || Date.now() - t0, totalMs: Date.now() - t0, reply: reply.slice(0, 40) };
  } catch (e) {
    return { ok: false, totalMs: Date.now() - t0, error: (e as Error).message.slice(0, 300) };
  }
}

function isRootPath(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).pathname === "/";
  } catch {
    return false;
  }
}

function anthropicRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function geminiRoot(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  return /\/v1(?:beta|alpha)$/i.test(clean) ? clean : `${clean}/v1beta`;
}

function ollamaRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/(?:v1|api)$/i, "");
}

function defaultAuth(protocol: Protocol): AuthStyle {
  switch (protocol) {
    case "anthropic":
      return "x-api-key";
    case "gemini":
      return "x-goog-api-key";
    case "ollama":
      return "none";
    default:
      return "bearer";
  }
}

export function authHeaders(t: LlmTarget): Record<string, string> {
  if (!t.apiKey) return {};
  switch (t.auth ?? defaultAuth(t.protocol)) {
    case "bearer":
      return { authorization: `Bearer ${t.apiKey}` };
    case "x-api-key":
      return { "x-api-key": t.apiKey };
    case "api-key":
      return { "api-key": t.apiKey };
    case "x-goog-api-key":
      return { "x-goog-api-key": t.apiKey };
    default:
      return {};
  }
}

async function fetchWithRootV1Fallback(url: string, base: string, suffix: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (res.status === 404 && (isRootPath(base) || !/\/v1(?:$|\/)/i.test(base))) {
    return fetch(`${base}/v1${suffix}`, init);
  }
  return res;
}

const MAX_MODEL_PAGES = 20;
const MAX_LISTED_MODELS = 5000;

interface ParsedModelsPage {
  ids: string[];
  hasMore: boolean;
  lastId?: string;
  nextPageToken?: string;
}

function parseModelsBody(raw: unknown): ParsedModelsPage {
  if (Array.isArray(raw)) {
    const ids = raw
      .map((m) => (typeof m === "string" ? m : typeof (m as { id?: unknown })?.id === "string" ? (m as { id: string }).id : typeof (m as { name?: unknown })?.name === "string" ? (m as { name: string }).name.replace(/^models\//, "") : ""))
      .filter(Boolean);
    return { ids, hasMore: false };
  }
  const body = (raw && typeof raw === "object" ? raw : {}) as {
    data?: unknown;
    models?: Array<{ id?: unknown; name?: unknown }>;
    has_more?: unknown;
    last_id?: unknown;
    nextPageToken?: unknown;
  };
  const dataArr = Array.isArray(body.data)
    ? body.data
    : body.data && typeof body.data === "object" && Array.isArray((body.data as { models?: unknown }).models)
      ? ((body.data as { models: unknown[] }).models)
      : [];
  const fromData = dataArr
    .map((m) => (typeof m === "string" ? m : typeof (m as { id?: unknown })?.id === "string" ? (m as { id: string }).id : typeof (m as { name?: unknown })?.name === "string" ? (m as { name: string }).name.replace(/^models\//, "") : ""))
    .filter(Boolean);
  const fromModels = (Array.isArray(body.models) ? body.models : [])
    .map((m) => (typeof m?.name === "string" ? m.name.replace(/^models\//, "") : typeof m?.id === "string" ? m.id : ""))
    .filter(Boolean);
  const ids = [...fromData, ...fromModels];
  const lastId = typeof body.last_id === "string" && body.last_id ? body.last_id : ids.length ? ids[ids.length - 1] : undefined;
  const nextPageToken = typeof body.nextPageToken === "string" && body.nextPageToken ? body.nextPageToken : undefined;
  return {
    ids,
    hasMore: body.has_more === true,
    lastId,
    nextPageToken,
  };
}

/** The model names a provider lists; follows pagination and auth/path fallbacks. */
export async function listModels(t: LlmTarget): Promise<string[]> {
  const base = t.baseUrl.replace(/\/+$/, "");
  const collected = new Set<string>();
  const collect = (ids: string[]) => {
    for (const id of ids) {
      if (collected.size < MAX_LISTED_MODELS) collected.add(id);
    }
  };

  if (t.protocol === "anthropic") {
    let activeHdrs: Record<string, string> = { "anthropic-version": "2023-06-01", ...authHeaders(t), ...t.headers };
    let endpoint = `${anthropicRoot(base)}/v1/models`;
    let useLimit = true;
    let afterId: string | undefined;

    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const qs = new URLSearchParams();
      if (useLimit) qs.set("limit", "1000");
      if (afterId) qs.set("after_id", afterId);
      const url = qs.size ? `${endpoint}?${qs.toString()}` : endpoint;

      let res = await fetch(url, { headers: activeHdrs, signal: AbortSignal.timeout(10_000) });

      // Many third-party Anthropic-compatible gateways require Authorization: Bearer instead of x-api-key.
      if (page === 0 && (res.status === 401 || res.status === 403) && !t.auth && t.apiKey) {
        const bearerHdrs: Record<string, string> = {
          "anthropic-version": "2023-06-01",
          authorization: `Bearer ${t.apiKey}`,
          ...t.headers,
        };
        const retry = await fetch(url, { headers: bearerHdrs, signal: AbortSignal.timeout(10_000) });
        if (retry.ok || (retry.status !== 401 && retry.status !== 403)) {
          activeHdrs = bearerHdrs;
          res = retry;
        }
      }

      // Some gateways reject ?limit=1000 with 400/422.
      if (page === 0 && useLimit && (res.status === 400 || res.status === 422)) {
        useLimit = false;
        res = await fetch(endpoint, { headers: activeHdrs, signal: AbortSignal.timeout(10_000) });
      }

      // Custom prefixed base URLs that already serve /models directly without /v1.
      if (page === 0 && res.status === 404 && endpoint !== `${base}/models`) {
        endpoint = `${base}/models`;
        const altUrl = useLimit ? `${endpoint}?limit=1000` : endpoint;
        res = await fetch(altUrl, { headers: activeHdrs, signal: AbortSignal.timeout(10_000) });
      }

      if (!res.ok) {
        if (page > 0 && collected.size > 0) break;
        throw new LlmError(`${t.provider}: HTTP ${res.status} ${scrub((await res.text().catch(() => "")).slice(0, 160), t.apiKey)}`);
      }
      const parsed = parseModelsBody(await res.json().catch(() => ({})));
      const before = collected.size;
      collect(parsed.ids);
      if (!parsed.hasMore || !parsed.lastId || parsed.lastId === afterId || collected.size === before || collected.size >= MAX_LISTED_MODELS) {
        break;
      }
      afterId = parsed.lastId;
    }
    return [...collected].sort();
  }

  const hdrs = { ...authHeaders(t), ...t.headers };

  if (t.protocol === "gemini") {
    const root = geminiRoot(base);
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const qs = new URLSearchParams({ pageSize: "1000" });
      if (pageToken) qs.set("pageToken", pageToken);
      const res = await fetch(`${root}/models?${qs.toString()}`, {
        headers: hdrs,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        if (page > 0 && collected.size > 0) break;
        throw new LlmError(`${t.provider}: HTTP ${res.status} ${scrub((await res.text().catch(() => "")).slice(0, 160), t.apiKey)}`);
      }
      const parsed = parseModelsBody(await res.json().catch(() => ({})));
      const before = collected.size;
      collect(parsed.ids);
      if (!parsed.nextPageToken || parsed.nextPageToken === pageToken || collected.size === before || collected.size >= MAX_LISTED_MODELS) {
        break;
      }
      pageToken = parsed.nextPageToken;
    }
    return [...collected].sort();
  }

  if (t.protocol === "ollama") {
    const oBase = ollamaRoot(base);
    let res = await fetch(`${oBase}/api/tags`, { headers: hdrs, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      res = await fetch(`${oBase}/v1/models`, { headers: hdrs, signal: AbortSignal.timeout(10_000) });
    }
    if (!res.ok) throw new LlmError(`${t.provider}: HTTP ${res.status} ${scrub((await res.text().catch(() => "")).slice(0, 160), t.apiKey)}`);
    collect(parseModelsBody(await res.json().catch(() => ({}))).ids);
    return [...collected].sort();
  }

  // OpenAI Chat / OpenAI Responses: support prefixed /v1 fallback and cursor pagination when exposed.
  let endpoint = `${base}/models`;
  let afterId: string | undefined;
  for (let page = 0; page < MAX_MODEL_PAGES; page++) {
    let res: Response;
    if (page === 0) {
      res = await fetchWithRootV1Fallback(endpoint, base, "/models", {
        headers: hdrs,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.url) {
        try {
          const resolved = new URL(res.url);
          endpoint = `${resolved.origin}${resolved.pathname}`;
        } catch {
          // keep endpoint
        }
      }
    } else {
      const qs = new URLSearchParams({ after: afterId! });
      res = await fetch(`${endpoint}?${qs.toString()}`, {
        headers: hdrs,
        signal: AbortSignal.timeout(10_000),
      });
    }
    if (!res.ok) {
      if (page > 0 && collected.size > 0) break;
      throw new LlmError(`${t.provider}: HTTP ${res.status} ${scrub((await res.text().catch(() => "")).slice(0, 160), t.apiKey)}`);
    }
    const parsed = parseModelsBody(await res.json().catch(() => ({})));
    const before = collected.size;
    collect(parsed.ids);
    if (!parsed.hasMore || !parsed.lastId || parsed.lastId === afterId || collected.size === before || collected.size >= MAX_LISTED_MODELS) {
      break;
    }
    afterId = parsed.lastId;
  }
  return [...collected].sort();
}

/** Default first-byte timeout for text-only streaming LLM responses. */
export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 15_000;
/** Expanded first-byte timeout when vision image blocks are attached (avoids 15s abort-retry storms). */
export const MULTIMODAL_FIRST_BYTE_TIMEOUT_MS = 45_000;
/** Default total wall-clock timeout for text-only LLM responses. */
export const DEFAULT_TOTAL_TIMEOUT_MS = 120_000;
/** Expanded total timeout when vision image blocks are attached. */
export const MULTIMODAL_TOTAL_TIMEOUT_MS = 180_000;

/** Returns true if any message in the request carries multimodal image content. */
export function hasMultimodalImageContent(messages: readonly Msg[]): boolean {
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type === "image") return true;
    }
  }
  return false;
}

/** Computes effective first-byte timeout: automatically lifts floor to 45s on multimodal vision turns. */
export function resolveEffectiveFirstByteMs(cfg: LlmConfig, req: LlmRequest): number {
  const base = cfg.firstByteMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS;
  return hasMultimodalImageContent(req.messages) ? Math.max(base, MULTIMODAL_FIRST_BYTE_TIMEOUT_MS) : base;
}

/** Computes effective total timeout: automatically lifts floor to 180s on multimodal vision turns. */
export function resolveEffectiveTotalMs(cfg: LlmConfig, req: LlmRequest): number {
  const base = cfg.totalMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  return hasMultimodalImageContent(req.messages) ? Math.max(base, MULTIMODAL_TOTAL_TIMEOUT_MS) : base;
}

/** What a protocol needs to know while a stream is read. */
interface Stream {
  /** Set once the answer has really started (text, a tool call, or reasoning). */
  started(): void;
}

function hasAnthropicCacheControlPayload(req: LlmRequest): boolean {
  const { stableSystem, wireMessages, sortedTools, explicitCompiledBlock } = prepareWirePayloadInputs(req);
  if (explicitCompiledBlock && stableSystem) return true;
  if (stableSystem && estimateTextTokens(stableSystem) >= ANTHROPIC_MIN_CACHEABLE_PROMPT_TOKENS) {
    return true;
  }
  if (sortedTools.length > 0) return true;
  return wireMessages.length >= 2;
}

/**
 * Calls `once()` with automatic HTTP 400/422 compatibility downgrade for third-party gateways
 * that reject Anthropic `cache_control`, OpenAI `stream_options`, or `prompt_cache_key`,
 * remembering downgraded capabilities per normalized `baseUrl`.
 */
async function onceWithCompatFallback(
  t: LlmTarget,
  cfg: LlmConfig,
  req: LlmRequest,
  label: string,
  wireCaps?: WireCapabilityMemory,
): Promise<LlmResult> {
  const normalizedBase = normalizeTransportBaseUrl(t.baseUrl);
  const capKey = normalizedBase ? `${t.protocol}\0${normalizedBase}` : "";
  const initialOpts: WireSerializeOptions = {
    disableCacheControl: Boolean(wireCaps && capKey && wireCaps.noCacheControl.has(capKey)),
    disableStreamOptions: Boolean(wireCaps && capKey && wireCaps.noStreamOptions.has(capKey)),
    disablePromptCacheKey: Boolean(wireCaps && capKey && wireCaps.noPromptCacheKey.has(capKey)),
  };
  const hasEffortOverride = Boolean(req.reasoningEffortOverride || req.adaptiveLightweightEffort);
  const shouldAttemptWireCompatDowngrade = (err: unknown): boolean => {
    const msg = (err as Error).message ?? "";
    if (!WIRE_COMPAT_HTTP_STATUS_RE.test(msg) || isContextOverflowError(err) || VISION_UNSUPPORTED_DETAIL_RE.test(msg)) {
      return false;
    }
    // Explicit cache/stream parameter rejection ALWAYS takes precedence over generic `invalid_value` / `unsupported_value`
    // tokens inside `EFFORT_UNSUPPORTED_DETAIL_RE`.
    if (WIRE_COMPAT_PARAM_HINT_RE.test(msg)) {
      return true;
    }
    if (EXPLICIT_EFFORT_KEYWORD_RE.test(msg)) {
      return false;
    }
    if (hasEffortOverride && EFFORT_UNSUPPORTED_DETAIL_RE.test(msg)) {
      return false;
    }
    return true;
  };
  try {
    return await once(t, cfg, req, initialOpts);
  } catch (err) {
    if (req.signal?.aborted) throw err;
    const msg = (err as Error).message ?? "";
    if (!shouldAttemptWireCompatDowngrade(err)) {
      throw err;
    }

    if (t.protocol === "anthropic" && !initialOpts.disableCacheControl && hasAnthropicCacheControlPayload(req)) {
      cfg.log?.(`${label} rejected Anthropic cache_control (HTTP 400/422); retrying without cache_control`);
      const res = await once(t, cfg, req, { ...initialOpts, disableCacheControl: true });
      if (wireCaps && capKey) wireCaps.noCacheControl.add(capKey);
      return res;
    }

    if (t.protocol === "openai") {
      const sentStreamOptions = !initialOpts.disableStreamOptions && t.extraBody?.stream_options === undefined;
      const sentCacheKey = !initialOpts.disablePromptCacheKey && Boolean(sanitizePromptCacheKey(req.promptCacheKey));
      if (!sentStreamOptions && !sentCacheKey) throw err;

      const mentionsStream = STREAM_OPTIONS_ERROR_HINT_RE.test(msg);
      const mentionsCacheKey = PROMPT_CACHE_KEY_ERROR_HINT_RE.test(msg);
      const dropStream = sentStreamOptions && (mentionsStream || !mentionsCacheKey);
      const dropCacheKey = sentCacheKey && (mentionsCacheKey || !mentionsStream);
      const downgradedOpts: WireSerializeOptions = {
        ...initialOpts,
        ...(dropStream ? { disableStreamOptions: true } : {}),
        ...(dropCacheKey ? { disablePromptCacheKey: true } : {}),
      };
      const droppedList = [
        ...(dropStream ? ["stream_options"] : []),
        ...(dropCacheKey ? ["prompt_cache_key"] : []),
      ].join("+");
      cfg.log?.(`${label} rejected OpenAI ${droppedList} (HTTP 400/422); retrying with compatible payload`);
      try {
        const res = await once(t, cfg, req, downgradedOpts);
        if (wireCaps && capKey) {
          if (dropStream) wireCaps.noStreamOptions.add(capKey);
          if (dropCacheKey) wireCaps.noPromptCacheKey.add(capKey);
        }
        return res;
      } catch (retryErr) {
        const stillHasFeature =
          (!downgradedOpts.disableStreamOptions && sentStreamOptions) ||
          (!downgradedOpts.disablePromptCacheKey && sentCacheKey);
        if (!req.signal?.aborted && stillHasFeature && shouldAttemptWireCompatDowngrade(retryErr)) {
          const fullDowngrade: WireSerializeOptions = {
            ...downgradedOpts,
            disableStreamOptions: true,
            disablePromptCacheKey: true,
          };
          const res = await once(t, cfg, req, fullDowngrade);
          if (wireCaps && capKey) {
            wireCaps.noStreamOptions.add(capKey);
            wireCaps.noPromptCacheKey.add(capKey);
          }
          return res;
        }
        throw retryErr;
      }
    }

    if (
      t.protocol === "openai-responses" &&
      !initialOpts.disablePromptCacheKey &&
      Boolean(sanitizePromptCacheKey(req.promptCacheKey))
    ) {
      cfg.log?.(`${label} rejected Responses prompt_cache_key (HTTP 400/422); retrying without prompt_cache_key`);
      const res = await once(t, cfg, req, { ...initialOpts, disablePromptCacheKey: true });
      if (wireCaps && capKey) wireCaps.noPromptCacheKey.add(capKey);
      return res;
    }

    throw err;
  }
}

/**
 * Calls `onceWithCompatFallback()` and, if an adaptive effort override triggers HTTP 400/422
 * unsupported-value from a strict upstream/custom gateway, retries cleanly (`minimal -> low`,
 * or drops override back to the user's configured effort) without ever failing the user's turn.
 */
async function onceWithEffortFallback(
  t: LlmTarget,
  cfg: LlmConfig,
  req: LlmRequest,
  label: string,
  wireCaps?: WireCapabilityMemory,
): Promise<LlmResult> {
  const hasOverride = Boolean(req.reasoningEffortOverride || req.adaptiveLightweightEffort);
  try {
    return await onceWithCompatFallback(t, cfg, req, label, wireCaps);
  } catch (err) {
    if (req.signal?.aborted || !hasOverride) throw err;
    const msg = (err as Error).message ?? "";
    if (!EFFORT_UNSUPPORTED_HTTP_STATUS_RE.test(msg) || !EFFORT_UNSUPPORTED_DETAIL_RE.test(msg)) {
      throw err;
    }
    const attempted = resolveEffectiveWireReasoningEffort(t, req.reasoningEffortOverride, req.adaptiveLightweightEffort);
    if (attempted.effectiveEffort === "minimal") {
      cfg.log?.(`${label} rejected effort=minimal (HTTP 400/422); retrying with effort=low`);
      try {
        return await onceWithCompatFallback(
          t,
          cfg,
          {
            ...req,
            adaptiveLightweightEffort: false,
            reasoningEffortOverride: "low",
          },
          label,
          wireCaps,
        );
      } catch (retryErr) {
        const retryMsg = (retryErr as Error).message ?? "";
        if (
          req.signal?.aborted ||
          !EFFORT_UNSUPPORTED_HTTP_STATUS_RE.test(retryMsg) ||
          !EFFORT_UNSUPPORTED_DETAIL_RE.test(retryMsg)
        ) {
          throw retryErr;
        }
        cfg.log?.(`${label} rejected effort=low (HTTP 400/422); retrying with configured effort`);
        return onceWithCompatFallback(
          t,
          cfg,
          {
            ...req,
            adaptiveLightweightEffort: false,
            reasoningEffortOverride: undefined,
          },
          label,
          wireCaps,
        );
      }
    }
    if (attempted.effectiveEffort !== attempted.configuredEffort) {
      cfg.log?.(`${label} rejected converged effort=${attempted.effectiveEffort} (HTTP 400/422); retrying with configured effort`);
      return onceWithCompatFallback(
        t,
        cfg,
        {
          ...req,
          adaptiveLightweightEffort: false,
          reasoningEffortOverride: undefined,
        },
        label,
        wireCaps,
      );
    }
    throw err;
  }
}

async function once(
  t: LlmTarget,
  cfg: LlmConfig,
  req: LlmRequest,
  wireOpts?: WireSerializeOptions,
): Promise<LlmResult> {
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  req.signal?.addEventListener("abort", onAbort, { once: true });
  let gotContent = false;
  const effectiveFirstByteMs = resolveEffectiveFirstByteMs(cfg, req);
  const effectiveTotalMs = resolveEffectiveTotalMs(cfg, req);
  const firstTimer = setTimeout(() => {
    if (!gotContent) ac.abort();
  }, effectiveFirstByteMs);
  const totalTimer = setTimeout(() => ac.abort(), effectiveTotalMs);
  const label = `${t.provider}:${t.model}`;
  const stream: Stream = { started: () => (gotContent = true) };
  try {
    const base = t.baseUrl.replace(/\/+$/, "");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(t.protocol === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}),
      ...authHeaders(t),
      ...t.headers,
    };
    let res: Response;
    if (t.protocol === "anthropic") {
      res = await fetch(`${anthropicRoot(base)}/v1/messages`, {
        method: "POST",
        signal: ac.signal,
        headers,
        body: JSON.stringify(mergeAnthropicBody(anthropicBody(t, req, wireOpts), t.extraBody)),
      });
    } else if (t.protocol === "gemini") {
      const baseGemini = geminiBody(t, req);
      const extraGenCfg =
        t.extraBody?.generationConfig &&
        typeof t.extraBody.generationConfig === "object" &&
        !Array.isArray(t.extraBody.generationConfig)
          ? (t.extraBody.generationConfig as Record<string, unknown>)
          : undefined;
      const mergedGemini = {
        ...baseGemini,
        ...t.extraBody,
        ...(extraGenCfg
          ? {
              generationConfig: {
                ...(baseGemini.generationConfig as Record<string, unknown>),
                ...extraGenCfg,
              },
            }
          : {}),
      };
      res = await fetch(`${geminiRoot(base)}/models/${encodeURIComponent(t.model)}:streamGenerateContent?alt=sse`, {
        method: "POST",
        signal: ac.signal,
        headers,
        body: JSON.stringify(mergedGemini),
      });
    } else if (t.protocol === "ollama") {
      res = await fetch(`${ollamaRoot(base)}/api/chat`, {
        method: "POST",
        signal: ac.signal,
        headers,
        body: JSON.stringify({ ...ollamaBody(t, req), ...t.extraBody }),
      });
    } else if (t.protocol === "openai-responses") {
      res = await fetchWithRootV1Fallback(`${base}/responses`, base, "/responses", {
        method: "POST",
        signal: ac.signal,
        headers,
        body: JSON.stringify({ ...responsesBody(t, req, wireOpts), ...t.extraBody }),
      });
    } else {
      const isMimo = base.includes("xiaomimimo.com") || t.provider === "mimo";
      const { effectiveEffort: explicitEffort } = resolveEffectiveWireReasoningEffort(
        t,
        req.reasoningEffortOverride,
        req.adaptiveLightweightEffort,
      );
      const autoExtra = isMimo
        ? req.tools.length === 0 || req.toolChoice === "none"
          ? !explicitEffort && (!t.extraBody || t.extraBody.thinking === undefined)
            ? { thinking: { type: "disabled" } }
            : undefined
          : {
              ...(!explicitEffort && t.extraBody?.reasoning_effort === undefined ? { reasoning_effort: "low" } : {}),
              ...(t.extraBody?.parallel_tool_calls === undefined ? { parallel_tool_calls: true } : {}),
              ...(t.extraBody?.max_tokens === undefined && (req.maxTokens ?? DEFAULT_MAX_ANSWER_TOKENS) < 2048 ? { max_tokens: 2048 } : {}),
            }
        : undefined;
      res = await fetchWithRootV1Fallback(`${base}/chat/completions`, base, "/chat/completions", {
        method: "POST",
        signal: ac.signal,
        headers,
        body: JSON.stringify({ ...openaiBody(t, req, wireOpts), ...autoExtra, ...t.extraBody }),
      });
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      throw new LlmError(`${label}: HTTP ${res.status} ${scrub(text, t.apiKey).slice(0, 200)}`);
    }
    const r =
      t.protocol === "ollama"
        ? await readOllama(ndjson(res.body as unknown as AsyncIterable<Uint8Array>), t, req, stream)
        : await (async () => {
            const events = sse(res.body as unknown as AsyncIterable<Uint8Array>);
            switch (t.protocol) {
              case "anthropic":
                return readAnthropic(events, t, req, stream);
              case "gemini":
                return readGemini(events, t, req, stream);
              case "openai-responses":
                return readResponses(events, t, req, stream);
              default:
                return readOpenai(events, t, req, stream);
            }
          })();
    // Reasoning counts as stream activity, but a completed turn needs text or a permitted tool call.
    const allowToolUse = req.tools.length > 0 && req.toolChoice !== "none";
    const usable = r.content.some((b) =>
      (b.type === "text" && b.text.trim()) || (b.type === "tool_use" && allowToolUse && b.name.trim()),
    );
    if (!usable) throw new LlmError(r.stopReason === "max_tokens" ? `${label}: empty answer (hit max_tokens)` : `${label}: empty answer`);
    const resolvedEffort = resolveEffectiveWireReasoningEffort(
      t,
      req.reasoningEffortOverride,
      req.adaptiveLightweightEffort,
    );
    return {
      ...r,
      ...(resolvedEffort.configuredEffort ? { configuredEffort: resolvedEffort.configuredEffort } : {}),
      ...(resolvedEffort.effectiveEffort ? { effectiveEffort: resolvedEffort.effectiveEffort } : {}),
    };
  } catch (e) {
    if (e instanceof LlmError) throw e;
    if (ac.signal.aborted && !req.signal?.aborted) throw new LlmError(`${label}: no answer in time`, { cause: e });
    throw new LlmError(`${label}: ${scrub((e as Error).message, t.apiKey)}`, { cause: e });
  } finally {
    clearTimeout(firstTimer);
    clearTimeout(totalTimer);
    req.signal?.removeEventListener("abort", onAbort);
  }
}

/** `data:` payloads of a server-sent event stream, parsed; `[DONE]` and junk are skipped. */
async function* sse(body: AsyncIterable<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let buf = "";
  const parseSseLine = (rawLine: string): { ok: true; value: any } | { ok: false } => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return { ok: false };
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return { ok: false };
    try {
      return { ok: true, value: JSON.parse(data) };
    } catch {
      /* keep-alive or broken line */
      return { ok: false };
    }
  };
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const parsed = parseSseLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (parsed.ok) yield parsed.value;
    }
  }
  buf += decoder.decode();
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const parsed = parseSseLine(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (parsed.ok) yield parsed.value;
  }
  if (buf.trim()) {
    const parsed = parseSseLine(buf);
    if (parsed.ok) yield parsed.value;
  }
}

/** Newline-delimited JSON objects (Ollama /api/chat). */
async function* ndjson(body: AsyncIterable<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        yield JSON.parse(line);
      } catch {
        /* partial or malformed line */
      }
    }
  }
  buf += decoder.decode();
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      yield JSON.parse(line);
    } catch {
      /* partial or malformed line */
    }
  }
  const rest = buf.trim();
  if (rest) {
    try {
      yield JSON.parse(rest);
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Anthropic Messages
// ---------------------------------------------------------------------------

function toAnthropicContent(content: string | ContentBlock[]): string | Array<Record<string, unknown>> {
  if (typeof content === "string") return content;
  return content.map((b) =>
    b.type === "image"
      ? { type: "image", source: { type: "base64", media_type: b.mimeType || "image/png", data: b.data } }
      : { ...b },
  );
}

function attachAnthropicMessageCacheBreakpoint(
  messages: Array<{ role: "user" | "assistant"; content: string | Array<Record<string, unknown>> }>,
): void {
  if (messages.length < 2) return;
  for (let idx = messages.length - 2; idx >= 0; idx -= 1) {
    const target = messages[idx]!;
    if (typeof target.content === "string") {
      if (!target.content.trim()) continue;
      target.content = [{ type: "text", text: target.content, cache_control: ANTHROPIC_EPHEMERAL_CACHE_CONTROL }];
      return;
    }
    if (Array.isArray(target.content) && target.content.length > 0) {
      for (let bIdx = target.content.length - 1; bIdx >= 0; bIdx -= 1) {
        const blk = target.content[bIdx]!;
        if (blk.type === "text" && typeof blk.text === "string" && !blk.text.trim()) continue;
        target.content[bIdx] = { ...blk, cache_control: ANTHROPIC_EPHEMERAL_CACHE_CONTROL };
        return;
      }
    }
  }
}

function anthropicBody(t: LlmTarget, req: LlmRequest, wireOpts?: WireSerializeOptions): Record<string, unknown> {
  const { stableSystem, dynamicSystemBlock, wireMessages, sortedTools, explicitCompiledBlock } =
    prepareWirePayloadInputs(req);
  const useCacheControl = !wireOpts?.disableCacheControl;
  const requestedMaxTokens = req.maxTokens ?? DEFAULT_MAX_ANSWER_TOKENS;
  const { effectiveEffort: effort } = resolveEffectiveWireReasoningEffort(
    t,
    req.reasoningEffortOverride,
    req.adaptiveLightweightEffort,
  );
  let maxTokens = requestedMaxTokens;
  let thinkingFields: Record<string, unknown> | undefined;

  if (effort === "off" || effort === "none") {
    thinkingFields = { thinking: { type: "disabled" } };
  } else if (effort) {
    const budgetTokens = ANTHROPIC_THINKING_BUDGET_TOKENS[effort] ?? ANTHROPIC_THINKING_BUDGET_TOKENS.medium!;
    const leaf = modelLeafLower(t.model);
    const outputEffort =
      effort === "minimal"
        ? "low"
        : effort === "ultra"
          ? "max"
          : effort === "xhigh"
            ? ANTHROPIC_XHIGH_CAPABLE_LEAF_RE.test(leaf)
              ? "xhigh"
              : "max"
            : effort;

    if (ANTHROPIC_ADAPTIVE_LEAF_RE.test(leaf)) {
      // Claude 4.7+ / 5.x native models use adaptive thinking + output_config.effort (reject budget_tokens).
      maxTokens = Math.max(requestedMaxTokens, budgetTokens + requestedMaxTokens);
      thinkingFields = {
        output_config: { effort: outputEffort },
        thinking: { type: "adaptive" },
      };
    } else if (ANTHROPIC_OUTPUT_CONFIG_LEAF_RE.test(leaf)) {
      // Claude 4.5 / 4.6 native models accept both output_config.effort and thinking.budget_tokens.
      maxTokens = Math.max(requestedMaxTokens, budgetTokens + requestedMaxTokens);
      thinkingFields = {
        output_config: { effort: outputEffort },
        thinking: { type: "enabled", budget_tokens: budgetTokens },
      };
    } else {
      // Claude 3.7 / 4.0 / 4.1 and third-party Anthropic-compatible proxies (DeepSeek/GLM/MiniMax/Kimi)
      // reject unknown `output_config` with HTTP 400; send standard `thinking.budget_tokens` only.
      maxTokens = Math.max(requestedMaxTokens, budgetTokens + requestedMaxTokens);
      thinkingFields = {
        thinking: { type: "enabled", budget_tokens: budgetTokens },
      };
    }
  }

  const shouldEmitAnthropicSystemBlocks =
    useCacheControl &&
    Boolean(stableSystem) &&
    (explicitCompiledBlock || estimateTextTokens(stableSystem) >= ANTHROPIC_MIN_CACHEABLE_PROMPT_TOKENS);

  const systemField = shouldEmitAnthropicSystemBlocks
    ? [
        { type: "text", text: stableSystem, cache_control: ANTHROPIC_EPHEMERAL_CACHE_CONTROL },
        ...(dynamicSystemBlock ? [{ type: "text", text: dynamicSystemBlock }] : []),
      ]
    : dynamicSystemBlock
      ? `${stableSystem}\n\n${dynamicSystemBlock}`
      : stableSystem;

  const anthropicMessages = wireMessages.map(({ role, content }) => ({
    role,
    content: toAnthropicContent(content),
  }));
  if (useCacheControl) {
    attachAnthropicMessageCacheBreakpoint(anthropicMessages);
  }

  const wireTools = sortedTools.length
    ? useCacheControl
      ? sortedTools.map((tool, idx) =>
          idx === sortedTools.length - 1
            ? { ...tool, cache_control: ANTHROPIC_EPHEMERAL_CACHE_CONTROL }
            : tool,
        )
      : sortedTools
    : undefined;

  return {
    model: t.model,
    max_tokens: maxTokens,
    stream: true,
    system: systemField,
    messages: anthropicMessages,
    ...(thinkingFields ?? {}),
    ...(wireTools
      ? {
          tools: wireTools,
          ...(req.toolChoice === "none" ? { tool_choice: { type: "none" } } : {}),
        }
      : {}),
  };
}

/**
 * Merges `extraBody` into an Anthropic Messages payload while preserving API invariants:
 * - If `extraBody` disables thinking (`thinking.type === "disabled"`), strip synthesized `output_config`.
 * - If `thinking.budget_tokens` is active, guarantee `max_tokens > budget_tokens` even when `extraBody`
 *   overrides `max_tokens` to a smaller number (preventing HTTP 400 `max_tokens < budget_tokens`).
 */
function mergeAnthropicBody(
  baseBody: Record<string, unknown>,
  extraBody?: Record<string, unknown>,
): Record<string, unknown> {
  if (!extraBody) return baseBody;
  const merged: Record<string, unknown> = { ...baseBody, ...extraBody };
  const thinking =
    merged.thinking && typeof merged.thinking === "object" && !Array.isArray(merged.thinking)
      ? (merged.thinking as Record<string, unknown>)
      : undefined;
  if (thinking?.type === "disabled" && !("output_config" in extraBody)) {
    delete merged.output_config;
  }
  const budget = typeof thinking?.budget_tokens === "number" ? thinking.budget_tokens : 0;
  const maxTokens = typeof merged.max_tokens === "number" ? merged.max_tokens : 0;
  if (budget > 0 && maxTokens <= budget) {
    if (typeof extraBody.max_tokens === "number" && extraBody.max_tokens > 1024) {
      merged.thinking = {
        ...thinking,
        budget_tokens: Math.max(1024, extraBody.max_tokens - 1024),
      };
    } else {
      merged.max_tokens = budget + DEFAULT_MAX_ANSWER_TOKENS;
    }
  }
  return merged;
}

/**
 * Suppresses empty and leading whitespace-only text deltas so whitespace chunks before prose
 * (or standalone newlines before tool calls) never prematurely close thinking or create empty bubbles.
 * Once any non-whitespace glyph arrives, all subsequent deltas (including interior spaces/newlines)
 * pass straight through unmodified.
 */
function createTextDeltaGate(onText?: (delta: string) => void): {
  push: (delta: string) => boolean;
} {
  let seenVisible = false;
  return {
    push(delta: string): boolean {
      if (!delta) return false;
      if (!seenVisible) {
        if (!/\S/.test(delta)) return false;
        seenVisible = true;
      }
      onText?.(delta);
      return true;
    },
  };
}

async function readAnthropic(events: AsyncGenerator<any>, t: LlmTarget, req: LlmRequest, stream: Stream): Promise<LlmResult> {
  const blocks: Array<{ type: string; text?: string; id?: string; name?: string; json?: string }> = [];
  const textGate = createTextDeltaGate(req.onText);
  let reasoning = "";
  let stopReason: string | null = null;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let sawUsage = false;
  const absorbAnthropicUsage = (u: any) => {
    if (!u || typeof u !== "object") return;
    const inp = readNonNegInt(u.input_tokens);
    const cacheRead = readNonNegInt(u.cache_read_input_tokens);
    const cacheCreate = readNonNegInt(u.cache_creation_input_tokens);
    const out = readNonNegInt(u.output_tokens);
    if (inp !== undefined) {
      uncachedInputTokens = Math.max(uncachedInputTokens, inp);
      sawUsage = true;
    }
    if (cacheRead !== undefined) {
      cacheReadTokens = Math.max(cacheReadTokens, cacheRead);
      sawUsage = true;
    }
    if (cacheCreate !== undefined) {
      cacheCreationTokens = Math.max(cacheCreationTokens, cacheCreate);
      sawUsage = true;
    }
    if (out !== undefined) {
      outputTokens = Math.max(outputTokens, out);
      sawUsage = true;
    }
  };
  for await (const d of events) {
    switch (d.type) {
      case "message_start":
        absorbAnthropicUsage(d.message?.usage);
        break;
      case "content_block_start": {
        stream.started();
        const b = d.content_block ?? {};
        const initialText = typeof b.text === "string" && textGate.push(b.text) ? b.text : "";
        if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking) {
          reasoning += b.thinking;
          req.onReasoning?.(b.thinking);
        }
        blocks[d.index] = { type: b.type, text: initialText, id: b.id, name: b.name, json: "" };
        break;
      }
      case "content_block_delta": {
        stream.started();
        const b = blocks[d.index];
        if (!b) break;
        if (d.delta?.type === "text_delta" && typeof d.delta.text === "string") {
          if (textGate.push(d.delta.text)) {
            b.text += d.delta.text;
          }
        } else if (d.delta?.type === "thinking_delta" && typeof d.delta.thinking === "string" && d.delta.thinking) {
          reasoning += d.delta.thinking;
          req.onReasoning?.(d.delta.thinking);
        } else if (d.delta?.type === "input_json_delta" && typeof d.delta.partial_json === "string") {
          b.json += d.delta.partial_json;
        }
        break;
      }
      case "message_delta":
        if (d.delta?.stop_reason) stopReason = d.delta.stop_reason;
        absorbAnthropicUsage(d.usage);
        break;
      case "error":
        throw new LlmError(`${t.provider}:${t.model}: ${scrub(String(d.error?.message ?? "stream error"), t.apiKey)}`);
    }
  }
  const content: ContentBlock[] = [];
  for (const b of blocks) {
    if (!b) continue;
    if (b.type === "text" && b.text && b.text.trim()) content.push({ type: "text", text: b.text });
    else if (b.type === "tool_use" && b.id && b.name) content.push({ type: "tool_use", id: b.id, name: b.name, input: parseArgs(b.json) });
  }
  const usage = sawUsage
    ? buildLlmUsage({
        inputTokens: uncachedInputTokens + cacheReadTokens + cacheCreationTokens,
        cachedTokens: cacheReadTokens,
        cacheCreationTokens,
        outputTokens,
      })
    : undefined;
  return {
    content,
    stopReason,
    model: t.model,
    ...(reasoning.trim() ? { reasoning } : {}),
    ...(usage ? { usage } : {}),
  };
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions
// ---------------------------------------------------------------------------

function openaiBody(t: LlmTarget, req: LlmRequest, wireOpts?: WireSerializeOptions): Record<string, unknown> {
  const { stableSystem, dynamicSystemBlock, wireMessages, sortedTools } = prepareWirePayloadInputs(req);
  const fullOpenAiSystem = dynamicSystemBlock ? `${stableSystem}\n\n${dynamicSystemBlock}` : stableSystem;
  const { effectiveEffort: effort } = resolveEffectiveWireReasoningEffort(
    t,
    req.reasoningEffortOverride,
    req.adaptiveLightweightEffort,
  );
  const cacheKey = !wireOpts?.disablePromptCacheKey ? sanitizePromptCacheKey(req.promptCacheKey) : undefined;
  return {
    model: t.model,
    stream: true,
    ...(!wireOpts?.disableStreamOptions ? { stream_options: { include_usage: true } } : {}),
    ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
    [t.maxTokensField ?? "max_tokens"]: req.maxTokens ?? DEFAULT_MAX_ANSWER_TOKENS,
    messages: [{ role: "system", content: fullOpenAiSystem }, ...toOpenaiMessages(wireMessages)],
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(sortedTools.length
      ? {
          tools: sortedTools.map((x) => ({ type: "function", function: { name: x.name, description: x.description, parameters: x.input_schema } })),
          ...(req.toolChoice === "none" ? { tool_choice: "none" } : {}),
        }
      : {}),
  };
}

/** Anthropic-shaped history to Chat Completions messages: tool results become `tool` messages right after the call. */
export function toOpenaiMessages(msgs: Msg[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const m of msgs) {
    if (typeof m.content === "string") {
      out.push({
        role: m.role,
        content: m.content,
        ...(m.role === "assistant" && m.reasoning ? { reasoning_content: m.reasoning } : {}),
      });
      continue;
    }
    const text = m.content
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (m.role === "assistant") {
      const calls = m.content
        .filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use")
        .map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      out.push({
        role: "assistant",
        content: text || null,
        ...(calls.length ? { tool_calls: calls } : {}),
        ...(m.reasoning ? { reasoning_content: m.reasoning } : {}),
      });
      continue;
    }
    for (const b of m.content) if (b.type === "tool_result") out.push({ role: "tool", tool_call_id: b.tool_use_id, content: b.content });
    const images = m.content.filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image");
    if (images.length) {
      const parts: Array<Record<string, unknown>> = [];
      if (text) parts.push({ type: "text", text });
      for (const img of images) {
        parts.push({ type: "image_url", image_url: { url: `data:${img.mimeType || "image/png"};base64,${img.data}` } });
      }
      out.push({ role: "user", content: parts });
    } else if (text) {
      out.push({ role: "user", content: text });
    }
  }
  return out;
}

const OPENAI_STOP: Record<string, string> = { tool_calls: "tool_use", function_call: "tool_use", stop: "end_turn", length: "max_tokens" };

async function readOpenai(events: AsyncGenerator<any>, t: LlmTarget, req: LlmRequest, stream: Stream): Promise<LlmResult> {
  const textGate = createTextDeltaGate(req.onText);
  let text = "";
  let reasoning = "";
  const calls: Array<{ id: string; name: string; args: string }> = [];
  let stopReason: string | null = null;
  let usage: LlmUsage | undefined;
  for await (const d of events) {
    if (d.error) throw new LlmError(`${t.provider}:${t.model}: ${scrub(String(d.error.message ?? d.error.code ?? "stream error"), t.apiKey)}`);
    if (d.usage && typeof d.usage === "object") {
      const u = d.usage;
      const inputTokens = readNonNegInt(u.prompt_tokens) ?? readNonNegInt(u.input_tokens);
      const cachedTokens =
        readNonNegInt(u.prompt_tokens_details?.cached_tokens) ??
        readNonNegInt(u.prompt_cache_hit_tokens) ??
        readNonNegInt(u.input_tokens_details?.cached_tokens) ??
        0;
      const cacheCreationTokens =
        readNonNegInt(u.cache_creation_input_tokens) ??
        readNonNegInt(u.prompt_cache_creation_tokens) ??
        0;
      const outputTokens = readNonNegInt(u.completion_tokens) ?? readNonNegInt(u.output_tokens);
      if (inputTokens !== undefined || outputTokens !== undefined || cachedTokens > 0 || cacheCreationTokens > 0) {
        const parsed = buildLlmUsage({
          inputTokens: inputTokens ?? 0,
          cachedTokens,
          cacheCreationTokens,
          outputTokens: outputTokens ?? 0,
        });
        if (parsed) usage = parsed;
      }
    }
    const ch = Array.isArray(d.choices) ? d.choices[0] : undefined;
    if (!ch) continue;
    const delta = ch.delta ?? {};
    // Process reasoning before prose when a single SSE chunk carries both, so thinking never reopens after prose starts.
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      stream.started();
      reasoning += delta.reasoning_content;
      req.onReasoning?.(delta.reasoning_content);
    } else if (typeof delta.reasoning === "string" && delta.reasoning) {
      stream.started();
      reasoning += delta.reasoning;
      req.onReasoning?.(delta.reasoning);
    } else if (typeof delta.reasoning_text === "string" && delta.reasoning_text) {
      stream.started();
      reasoning += delta.reasoning_text;
      req.onReasoning?.(delta.reasoning_text);
    }
    if (typeof delta.content === "string" && delta.content) {
      stream.started();
      if (textGate.push(delta.content)) {
        text += delta.content;
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        stream.started();
        let i: number = typeof tc.index === "number" ? tc.index : calls.length - 1;
        if (typeof tc.index !== "number" && (i < 0 || (tc.id && calls[i]!.id && calls[i]!.id !== tc.id))) i = calls.length;
        const c = (calls[i] ??= { id: "", name: "", args: "" });
        if (typeof tc.id === "string" && tc.id) c.id = tc.id;
        if (typeof tc.function?.name === "string" && tc.function.name && !c.name) c.name = tc.function.name;
        if (typeof tc.function?.arguments === "string") c.args += tc.function.arguments;
        else if (tc.function?.arguments && typeof tc.function.arguments === "object") c.args = JSON.stringify(tc.function.arguments);
      }
    }
    if (ch.finish_reason) stopReason = OPENAI_STOP[ch.finish_reason] ?? ch.finish_reason;
  }
  const content: ContentBlock[] = [];
  if (text.trim()) content.push({ type: "text", text });
  calls.forEach((c, n) => {
    if (!c?.name) return;
    content.push({ type: "tool_use", id: c.id || `call_${Date.now().toString(36)}_${n}`, name: c.name, input: parseArgs(c.args) });
  });
  return {
    content,
    stopReason,
    model: t.model,
    ...(reasoning.trim() ? { reasoning } : {}),
    ...(usage ? { usage } : {}),
  };
}

// ---------------------------------------------------------------------------
// OpenAI Responses API (/responses, Codex)
// ---------------------------------------------------------------------------

export function toResponsesInput(msgs: Msg[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const m of msgs) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const text = m.content
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (m.role === "assistant") {
      if (text) out.push({ role: "assistant", content: text });
      for (const b of m.content) {
        if (b.type === "tool_use") {
          out.push({ type: "function_call", call_id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) });
        }
      }
      continue;
    }
    for (const b of m.content) {
      if (b.type === "tool_result") out.push({ type: "function_call_output", call_id: b.tool_use_id, output: b.content });
    }
    const images = m.content.filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image");
    if (images.length) {
      const parts: Array<Record<string, unknown>> = [];
      if (text) parts.push({ type: "input_text", text });
      for (const img of images) {
        parts.push({ type: "input_image", image_url: `data:${img.mimeType || "image/png"};base64,${img.data}` });
      }
      out.push({ role: "user", content: parts });
    } else if (text) {
      out.push({ role: "user", content: text });
    }
  }
  return out;
}

function responsesBody(t: LlmTarget, req: LlmRequest, wireOpts?: WireSerializeOptions): Record<string, unknown> {
  const { stableSystem, dynamicSystemBlock, wireMessages, sortedTools } = prepareWirePayloadInputs(req);
  const fullInstructions = dynamicSystemBlock ? `${stableSystem}\n\n${dynamicSystemBlock}` : stableSystem;
  const { effectiveEffort: effort } = resolveEffectiveWireReasoningEffort(
    t,
    req.reasoningEffortOverride,
    req.adaptiveLightweightEffort,
  );
  const cacheKey = !wireOpts?.disablePromptCacheKey ? sanitizePromptCacheKey(req.promptCacheKey) : undefined;
  return {
    model: t.model,
    stream: true,
    ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
    instructions: fullInstructions,
    max_output_tokens: Math.max(16, req.maxTokens ?? DEFAULT_MAX_ANSWER_TOKENS),
    input: toResponsesInput(wireMessages),
    ...(effort ? { reasoning: { effort } } : {}),
    ...(sortedTools.length
      ? {
          tools: sortedTools.map((x) => ({ type: "function", name: x.name, description: x.description, parameters: x.input_schema })),
          ...(req.toolChoice === "none" ? { tool_choice: "none" } : {}),
        }
      : {}),
  };
}

async function readResponses(events: AsyncGenerator<any>, t: LlmTarget, req: LlmRequest, stream: Stream): Promise<LlmResult> {
  const textGate = createTextDeltaGate(req.onText);
  let text = "";
  let reasoning = "";
  const callsByKey = new Map<string, { callId: string; name: string; args: string }>();
  const callOrder: string[] = [];
  const getCall = (key: string) => {
    let c = callsByKey.get(key);
    if (!c) {
      c = { callId: "", name: "", args: "" };
      callsByKey.set(key, c);
      callOrder.push(key);
    }
    return c;
  };
  let stopReason: string | null = null;
  let usage: LlmUsage | undefined;
  const absorbResponsesUsage = (u: any) => {
    if (!u || typeof u !== "object") return;
    const inputTokens = readNonNegInt(u.input_tokens) ?? readNonNegInt(u.prompt_tokens);
    const cachedTokens =
      readNonNegInt(u.input_tokens_details?.cached_tokens) ??
      readNonNegInt(u.prompt_tokens_details?.cached_tokens) ??
      0;
    const cacheCreationTokens = readNonNegInt(u.cache_creation_input_tokens) ?? 0;
    const outputTokens = readNonNegInt(u.output_tokens) ?? readNonNegInt(u.completion_tokens);
    if (inputTokens !== undefined || outputTokens !== undefined || cachedTokens > 0 || cacheCreationTokens > 0) {
      const parsed = buildLlmUsage({
        inputTokens: inputTokens ?? 0,
        cachedTokens,
        cacheCreationTokens,
        outputTokens: outputTokens ?? 0,
      });
      if (parsed) usage = parsed;
    }
  };
  for await (const d of events) {
    if (d.type === "error" || d.type === "response.failed") {
      const msg = d.error?.message ?? d.response?.error?.message ?? d.message ?? "responses stream error";
      throw new LlmError(`${t.provider}:${t.model}: ${scrub(String(msg), t.apiKey)}`);
    }
    if (d.response?.usage) absorbResponsesUsage(d.response.usage);
    else if (d.usage) absorbResponsesUsage(d.usage);
    if (d.type === "response.output_text.delta" && typeof d.delta === "string" && d.delta) {
      stream.started();
      if (textGate.push(d.delta)) {
        text += d.delta;
      }
    } else if (d.type === "response.output_text.done" && !text && typeof d.text === "string" && d.text) {
      stream.started();
      if (textGate.push(d.text)) {
        text += d.text;
      }
    } else if (d.type === "response.reasoning_summary_text.delta" || d.type === "response.reasoning_text.delta") {
      stream.started();
      if (typeof d.delta === "string" && d.delta) {
        reasoning += d.delta;
        req.onReasoning?.(d.delta);
      } else {
        req.onReasoning?.(undefined);
      }
    } else if (d.type === "response.output_item.added" && d.item?.type === "function_call") {
      stream.started();
      const key = String(d.item.id ?? d.output_index ?? callOrder.length);
      const c = getCall(key);
      if (typeof d.item.call_id === "string" && d.item.call_id) c.callId = d.item.call_id;
      else if (typeof d.item.id === "string" && d.item.id && !c.callId) c.callId = d.item.id;
      if (typeof d.item.name === "string" && d.item.name) c.name = d.item.name;
      if (typeof d.item.arguments === "string" && d.item.arguments) c.args += d.item.arguments;
    } else if (d.type === "response.function_call_arguments.delta" && typeof d.delta === "string") {
      stream.started();
      const key = String(d.item_id ?? d.output_index ?? callOrder[callOrder.length - 1] ?? 0);
      getCall(key).args += d.delta;
    } else if (d.type === "response.function_call_arguments.done" && typeof d.arguments === "string") {
      const key = String(d.item_id ?? d.output_index ?? callOrder[callOrder.length - 1] ?? 0);
      const c = getCall(key);
      if (!c.args) c.args = d.arguments;
    } else if (d.type === "response.output_item.done" && d.item?.type === "function_call") {
      stream.started();
      const key = String(d.item.id ?? d.output_index ?? callOrder[callOrder.length - 1] ?? 0);
      const c = getCall(key);
      if (typeof d.item.call_id === "string" && d.item.call_id) c.callId = d.item.call_id;
      else if (typeof d.item.id === "string" && d.item.id && !c.callId) c.callId = d.item.id;
      if (typeof d.item.name === "string" && d.item.name) c.name = d.item.name;
      if (typeof d.item.arguments === "string" && d.item.arguments && !c.args) c.args = d.item.arguments;
    } else if (d.type === "response.completed") {
      stopReason = callOrder.some((k) => callsByKey.get(k)?.name) ? "tool_use" : "end_turn";
    }
  }
  const content: ContentBlock[] = [];
  if (text.trim()) content.push({ type: "text", text });
  callOrder.forEach((key, n) => {
    const c = callsByKey.get(key);
    if (!c?.name) return;
    content.push({ type: "tool_use", id: c.callId || `call_${Date.now().toString(36)}_${n}`, name: c.name, input: parseArgs(c.args) });
  });
  return {
    content,
    stopReason: stopReason ?? (content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"),
    model: t.model,
    ...(reasoning.trim() ? { reasoning } : {}),
    ...(usage ? { usage } : {}),
  };
}

// ---------------------------------------------------------------------------
// Google Gemini Native API (/v1beta/models/...:streamGenerateContent?alt=sse)
// ---------------------------------------------------------------------------

export function toGeminiContents(msgs: Msg[]): Array<Record<string, unknown>> {
  const idToName = new Map<string, string>();
  const out: Array<Record<string, unknown>> = [];
  for (const m of msgs) {
    const role = m.role === "assistant" ? "model" : "user";
    if (typeof m.content === "string") {
      out.push({ role, parts: [{ text: m.content }] });
      continue;
    }
    const parts: Array<Record<string, unknown>> = [];
    for (const b of m.content) {
      if (b.type === "text" && b.text) {
        parts.push({ text: b.text });
      } else if (b.type === "image" && b.data) {
        parts.push({ inlineData: { mimeType: b.mimeType || "image/png", data: b.data } });
      } else if (b.type === "tool_use") {
        idToName.set(b.id, b.name);
        parts.push({ functionCall: { name: b.name, args: (b.input && typeof b.input === "object" ? b.input : {}) as Record<string, unknown> } });
      } else if (b.type === "tool_result") {
        parts.push({
          functionResponse: {
            name: idToName.get(b.tool_use_id) ?? b.tool_use_id,
            response: { content: b.content, ...(b.is_error ? { is_error: true } : {}) },
          },
        });
      }
    }
    if (parts.length) out.push({ role, parts });
  }
  return out;
}

function geminiBody(t: LlmTarget, req: LlmRequest): Record<string, unknown> {
  const { stableSystem, dynamicSystemBlock, wireMessages, sortedTools } = prepareWirePayloadInputs(req);
  const fullGeminiSystem = dynamicSystemBlock ? `${stableSystem}\n\n${dynamicSystemBlock}` : stableSystem;
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: req.maxTokens ?? DEFAULT_MAX_ANSWER_TOKENS,
  };
  const { effectiveEffort: effort } = resolveEffectiveWireReasoningEffort(
    t,
    req.reasoningEffortOverride,
    req.adaptiveLightweightEffort,
  );
  if (effort) {
    if (effort === "off" || effort === "none") {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    } else if (GEMINI_LEVEL_API_LEAF_RE.test(modelLeafLower(t.model))) {
      generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingLevel: GEMINI_THINKING_LEVELS[effort] ?? "HIGH",
      };
    } else {
      generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingBudget: GEMINI_THINKING_BUDGET_TOKENS[effort] ?? GEMINI_THINKING_BUDGET_TOKENS.medium!,
      };
    }
  }
  return {
    systemInstruction: { parts: [{ text: fullGeminiSystem }] },
    contents: toGeminiContents(wireMessages),
    ...(sortedTools.length
      ? {
          tools: [{ functionDeclarations: sortedTools.map((x) => ({ name: x.name, description: x.description, parameters: x.input_schema })) }],
          ...(req.toolChoice === "none" ? { toolConfig: { functionCallingConfig: { mode: "NONE" } } } : {}),
        }
      : {}),
    generationConfig,
  };
}

async function readGemini(events: AsyncGenerator<any>, t: LlmTarget, req: LlmRequest, stream: Stream): Promise<LlmResult> {
  const textGate = createTextDeltaGate(req.onText);
  let text = "";
  let reasoning = "";
  const calls: Array<{ id: string; name: string; input: unknown }> = [];
  let stopReason: string | null = null;
  let seq = 0;
  let usage: LlmUsage | undefined;
  for await (const d of events) {
    if (d.error) throw new LlmError(`${t.provider}:${t.model}: ${scrub(String(d.error.message ?? d.error.status ?? "gemini error"), t.apiKey)}`);
    if (d.usageMetadata && typeof d.usageMetadata === "object") {
      const u = d.usageMetadata;
      const inputTokens = readNonNegInt(u.promptTokenCount);
      const cachedTokens = readNonNegInt(u.cachedContentTokenCount) ?? 0;
      const candOut = readNonNegInt(u.candidatesTokenCount) ?? 0;
      const thoughtOut = readNonNegInt(u.thoughtsTokenCount) ?? 0;
      const outputTokens = candOut + thoughtOut;
      if (inputTokens !== undefined || outputTokens > 0 || cachedTokens > 0) {
        const parsed = buildLlmUsage({
          inputTokens: inputTokens ?? 0,
          cachedTokens,
          cacheCreationTokens: 0,
          outputTokens,
        });
        if (parsed) usage = parsed;
      }
    }
    const cand = Array.isArray(d.candidates) ? d.candidates[0] : undefined;
    if (!cand) continue;
    const parts = Array.isArray(cand.content?.parts) ? cand.content.parts : [];
    for (const part of parts) {
      if (part.thought) {
        stream.started();
        if (typeof part.text === "string" && part.text) {
          reasoning += part.text;
          req.onReasoning?.(part.text);
        } else {
          req.onReasoning?.(undefined);
        }
        continue;
      }
      if (typeof part.text === "string" && part.text) {
        stream.started();
        if (textGate.push(part.text)) {
          text += part.text;
        }
      }
      if (part.functionCall?.name) {
        stream.started();
        calls.push({
          id: `call_gem_${Date.now().toString(36)}_${seq++}`,
          name: String(part.functionCall.name),
          input: part.functionCall.args && typeof part.functionCall.args === "object" ? part.functionCall.args : {},
        });
      }
    }
    if (cand.finishReason) {
      stopReason = calls.length ? "tool_use" : cand.finishReason === "STOP" ? "end_turn" : String(cand.finishReason).toLowerCase();
    }
  }
  const content: ContentBlock[] = [];
  if (text.trim()) content.push({ type: "text", text });
  for (const c of calls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
  return {
    content,
    stopReason: calls.length ? "tool_use" : stopReason,
    model: t.model,
    ...(reasoning.trim() ? { reasoning } : {}),
    ...(usage ? { usage } : {}),
  };
}

// ---------------------------------------------------------------------------
// Ollama Native API (/api/chat)
// ---------------------------------------------------------------------------

function toOllamaMessages(msgs: Msg[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const m of msgs) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const text = m.content
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (m.role === "assistant") {
      const calls = m.content
        .filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use")
        .map((b) => ({ function: { name: b.name, arguments: b.input && typeof b.input === "object" ? b.input : {} } }));
      out.push(calls.length ? { role: "assistant", content: text || "", tool_calls: calls } : { role: "assistant", content: text });
      continue;
    }
    for (const b of m.content) if (b.type === "tool_result") out.push({ role: "tool", content: b.content });
    const images = m.content.filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image");
    if (images.length) {
      out.push({ role: "user", content: text || "请结合这张截图继续。", images: images.map((img) => img.data) });
    } else if (text) {
      out.push({ role: "user", content: text });
    }
  }
  return out;
}

function ollamaBody(t: LlmTarget, req: LlmRequest): Record<string, unknown> {
  const { stableSystem, dynamicSystemBlock, wireMessages, sortedTools } = prepareWirePayloadInputs(req);
  const fullOllamaSystem = dynamicSystemBlock ? `${stableSystem}\n\n${dynamicSystemBlock}` : stableSystem;
  const { effectiveEffort: effort } = resolveEffectiveWireReasoningEffort(
    t,
    req.reasoningEffortOverride,
    req.adaptiveLightweightEffort,
  );
  const thinkField =
    effort === "off" || effort === "none"
      ? { think: false }
      : effort === "minimal" || effort === "low"
        ? { think: "low" }
        : effort === "medium"
          ? { think: "medium" }
          : effort
            ? { think: "high" }
            : undefined;
  return {
    model: t.model,
    stream: true,
    messages: [{ role: "system", content: fullOllamaSystem }, ...toOllamaMessages(wireMessages)],
    ...(thinkField ?? {}),
    ...(sortedTools.length
      ? { tools: sortedTools.map((x) => ({ type: "function", function: { name: x.name, description: x.description, parameters: x.input_schema } })) }
      : {}),
    ...(req.maxTokens ? { options: { num_predict: req.maxTokens } } : {}),
  };
}

async function readOllama(events: AsyncGenerator<any>, t: LlmTarget, req: LlmRequest, stream: Stream): Promise<LlmResult> {
  const textGate = createTextDeltaGate(req.onText);
  let text = "";
  let reasoning = "";
  const calls: Array<{ id: string; name: string; input: unknown }> = [];
  let seq = 0;
  let usage: LlmUsage | undefined;
  for await (const d of events) {
    if (d.error) throw new LlmError(`${t.provider}:${t.model}: ${scrub(String(d.error), t.apiKey)}`);
    if (d.prompt_eval_count !== undefined || d.eval_count !== undefined) {
      const parsed = buildLlmUsage({
        inputTokens: readNonNegInt(d.prompt_eval_count) ?? 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: readNonNegInt(d.eval_count) ?? 0,
      });
      if (parsed) usage = parsed;
    }
    const msg = d.message;
    if (msg) {
      if (typeof msg.thinking === "string" && msg.thinking) {
        stream.started();
        reasoning += msg.thinking;
        req.onReasoning?.(msg.thinking);
      }
      if (typeof msg.content === "string" && msg.content) {
        stream.started();
        if (textGate.push(msg.content)) {
          text += msg.content;
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const name = tc?.function?.name;
          if (!name) continue;
          stream.started();
          const rawArgs = tc.function.arguments;
          const input = typeof rawArgs === "string" ? parseArgs(rawArgs) : rawArgs && typeof rawArgs === "object" ? rawArgs : {};
          calls.push({ id: `call_ol_${Date.now().toString(36)}_${seq++}`, name: String(name), input });
        }
      }
    }
  }
  const content: ContentBlock[] = [];
  if (text.trim()) content.push({ type: "text", text });
  for (const c of calls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
  return {
    content,
    stopReason: calls.length ? "tool_use" : "end_turn",
    model: t.model,
    ...(reasoning.trim() ? { reasoning } : {}),
    ...(usage ? { usage } : {}),
  };
}

function parseArgs(json: string | undefined): unknown {
  if (!json || !json.trim()) return {};
  try {
    return JSON.parse(json);
  } catch {
    return {};
  }
}

function scrub(s: string, key: string | undefined): string {
  return key ? s.split(key).join("[redacted]") : s;
}
