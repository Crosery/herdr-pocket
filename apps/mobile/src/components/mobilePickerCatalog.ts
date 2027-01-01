import { stripModelEffortSuffix, type AgentModelsResult } from "@herdr-pocket/protocol";
import { isEquivalentMobileModel } from "../lib/mobileModelSelection";

type Option = AgentModelsResult["models"][number];

const key = (id: string) => id.trim().toLowerCase();

/** Never select a provider by catalog order or by a narrowing search. */
export function pickerCatalog(models: Option[], current: string, exact: boolean, optionId?: string) {
  const byId = new Map<string, Option>();
  const ambiguous = new Set<string>();
  for (const model of models) {
    const id = key(model.id);
    const prev = byId.get(id);
    if (!prev) byId.set(id, model);
    // The switch contract sends only modelId. Two providers with the same
    // wire ID cannot be addressed independently; don't invent a prefix.
    else if (key(prev.provider ?? "") !== key(model.provider ?? "")) ambiguous.add(id);
  }
  const rows = [...byId.values()];
  const target = key(stripModelEffortSuffix(current));
  let selected = byId.get(key(current)) ?? byId.get(target);
  if (!selected && target) {
    const byEffort = rows.filter(m => m.effortModelMap &&
      Object.values(m.effortModelMap).some(value => value && key(value) === target));
    const candidates = byEffort.length ? byEffort : rows.filter(m => isEquivalentMobileModel(m.id, current, exact));
    if (candidates.length === 1) selected = candidates[0];
    // Some harnesses send a resolved option for a non-catalog alias.
    else if (!candidates.length && optionId && current.startsWith("@")) selected = byId.get(key(optionId));
  }
  if (selected && ambiguous.has(key(selected.id))) selected = undefined;
  return {
    rows: selected ? [selected, ...rows.filter(row => row !== selected)] : rows,
    selected,
    ambiguous,
  };
}

export function pickerMatches(models: Option[], query: string) {
  const words = key(query).split(/\s+/);
  return models.filter(m => {
    const haystack = key([m.id, m.label, m.provider].join(" "));
    return words.every(word => haystack.includes(word));
  });
}
