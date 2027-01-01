import { HIGH_REASONING_EFFORT_TIERS } from "./adaptiveEffort.ts";
import type { LlmConfig, LlmRequest, Msg } from "./llmTypes.ts";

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

/** High reasoning has the same silent-start allowance as vision. Do not
 * lengthen normal/fallback turns, the hard wall clock, or explicit text budgets. */
export function firstActivityBudget(cfg: LlmConfig, req: LlmRequest, wireEffort?: string): number {
  const costly = wireEffort && HIGH_REASONING_EFFORT_TIERS.has(wireEffort);
  const base = cfg.firstByteMs ?? (costly ? MULTIMODAL_FIRST_BYTE_TIMEOUT_MS : DEFAULT_FIRST_BYTE_TIMEOUT_MS);
  return hasMultimodalImageContent(req.messages) ? Math.max(base, MULTIMODAL_FIRST_BYTE_TIMEOUT_MS) : base;
}

/** Computes effective total timeout: automatically lifts floor to 180s on multimodal vision turns. */
export function resolveEffectiveTotalMs(cfg: LlmConfig, req: LlmRequest): number {
  const base = cfg.totalMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  return hasMultimodalImageContent(req.messages) ? Math.max(base, MULTIMODAL_TOTAL_TIMEOUT_MS) : base;
}
