/** Transport-neutral chat contracts. Tool declarations and routing must not load a wire client. */
import type { ModelAuth, ModelProtocol } from "@herdr-pocket/protocol";
import type { CompiledSystemPrompt } from "./promptBoundary.ts";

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
  /** Reset provisional content when a retry changes the underlying stream. */
  onAttemptStart?: () => void;
  /** Do not synthesize a terminal marker on unconfirmed EOF. */
  requireFinalEvent?: boolean;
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
