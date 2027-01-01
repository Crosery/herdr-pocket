/** Wire and storage clients share a prompt boundary, not the compiler or retrieval pipeline. */
declare const STATIC_PREFIX_BRAND: unique symbol;
declare const DYNAMIC_CTX_BRAND: unique symbol;

export type StaticSystemPrefix = string & { readonly [STATIC_PREFIX_BRAND]: true };
export type DynamicTurnContext = string & { readonly [DYNAMIC_CTX_BRAND]: true };

export interface CompiledSystemPrompt {
  readonly stable: StaticSystemPrefix;
  readonly dynamic?: DynamicTurnContext;
}

const PROMPT_BOUNDARY_TAG_RE =
  /<\s*(\/?)\s*(system(?:-reminder)?|assistant|user|instructions|tool_call|tool_use|tool_result|function_calls|pocket_[a-z0-9_]+)(\s[^>]*?)?\s*(\/?)\s*>/gi;
const CHATML_BOUNDARY_TOKEN_RE = /<\|(im_start|im_end|endoftext|system|user|assistant)\|>/gi;

/**
 * Escapes XML-like & ChatML prompt boundary tags (including whitespace and self-closing
 * variants) inside untrusted dynamic and core-memory payloads so external messages,
 * terminal lines, or recalled notes cannot inject synthetic role/system tags.
 */
export function escapeTagPayload(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(PROMPT_BOUNDARY_TAG_RE, (full) => `&lt;${full.slice(1, -1)}&gt;`)
    .replace(CHATML_BOUNDARY_TOKEN_RE, (_all, tok: string) => `&lt;|${tok}|&gt;`);
}
