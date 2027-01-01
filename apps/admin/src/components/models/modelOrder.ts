import type { ModelRef } from "../../lib/api";

// Same limit as relay configstore's MAX_MODELS. A full chain may be reordered, never truncated.
export const MAX_MODELS = 12;
type ModelOrder = { ok: true; models: ModelRef[] } | { ok: false; reason: string };

function modelKey(entry: ModelRef) {
  // Provider IDs cannot contain a colon. Model IDs may contain one.
  return entry.provider + ":" + entry.model;
}

export function withModels(chain: readonly ModelRef[], additions: readonly ModelRef[], promote: boolean): ModelOrder {
  const existing = new Map<string, ModelRef>(chain.map(item => [modelKey(item), item]));
  const selected = new Map<string, ModelRef>();
  for (const item of additions) {
    const key = modelKey(item);
    if (selected.has(key)) continue;
    // Keep existing per-model settings when an already active candidate changes position.
    selected.set(key, existing.get(key) ?? item);
    existing.delete(key);
  }
  if (existing.size + selected.size > MAX_MODELS) {
    return { ok: false, reason: `模型顺位最多 ${MAX_MODELS} 项，请先移除已有模型或减少本次选择。` };
  }
  const models = promote ? [...selected.values(), ...existing.values()] : [...existing.values(), ...selected.values()];
  return { ok: true, models };
}

export function providerRemoval(chain: readonly ModelRef[], id: string) {
  const affected = chain.filter(item => item.provider === id).length;
  return { affected, wouldEmpty: affected > 0 && affected === chain.length };
}
