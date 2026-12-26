import { buildLlmUsage, type LlmUsage } from "./llm.ts";

export function accumulateTurnUsage(prev: LlmUsage | undefined, next: LlmUsage | undefined): LlmUsage | undefined {
  if (!next) return prev;
  if (!prev) return { ...next };
  return buildLlmUsage({
    inputTokens: prev.inputTokens + next.inputTokens,
    cachedTokens: prev.cachedTokens + next.cachedTokens,
    cacheCreationTokens: prev.cacheCreationTokens + next.cacheCreationTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
  });
}

export function usageTelemetryData(usage: LlmUsage | undefined): Record<string, number> {
  if (!usage) return {};
  return {
    inputTokens: usage.inputTokens,
    cachedTokens: usage.cachedTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    outputTokens: usage.outputTokens,
    cacheHitPct: usage.cacheHitPct,
  };
}

export function usageLogSuffix(usage: LlmUsage | undefined): string {
  if (!usage) return "";
  return ` in=${usage.inputTokens} cached=${usage.cachedTokens} (${usage.cacheHitPct}%)`;
}
