import { inferModelThinkingLevels, type AgentModelOption, type AgentThinkingLevel } from "@herdr-pocket/protocol";

function extractThinkingList(raw: unknown): string[] | undefined {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { efforts?: unknown }).efforts)
      ? (raw as { efforts: unknown[] }).efforts
      : null;
  if (!arr) return undefined;
  const cleaned = arr
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());
  return cleaned.length ? cleaned : undefined;
}

/** Parses `omp models --json` safely and extracts chat models plus per-model thinking levels. */
export function parseOmpModelsJson(raw: string): AgentModelOption[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const rows = Array.isArray((parsed as { models?: unknown })?.models)
    ? (parsed as { models: unknown[] }).models
    : Array.isArray(parsed)
      ? parsed
      : [];
  const out: AgentModelOption[] = [];
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const item = r as Record<string, unknown>;
    if (typeof item.kind === "string" && item.kind !== "chat") continue;
    const id = String(item.selector ?? item.id ?? "").trim();
    if (!id) continue;
    const label = String(item.name ?? item.id ?? id).trim() || id;
    const provider = typeof item.provider === "string" && item.provider.trim() ? item.provider.trim() : undefined;
    const contextWindow = typeof item.contextWindow === "number" && item.contextWindow > 0 ? item.contextWindow : undefined;
    const reasoning = typeof item.reasoning === "boolean" ? item.reasoning : undefined;
    const thinkingLevels = reasoning === false ? undefined : extractThinkingList(item.thinking);
    out.push({
      id,
      label,
      ...(provider ? { provider } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(thinkingLevels?.length ? { thinkingLevels } : {}),
      source: "catalog",
    });
  }
  return out;
}

const AGY_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const AGY_EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;

/** Parses `agy models` (`<id>\t<label>`) output and groups sibling effort variants by stem. */
export function parseAgyModelsText(raw: string): AgentModelOption[] {
  const entries: Array<{ id: string; label: string; stem?: string }> = [];
  const groups = new Map<string, Map<string, string>>();

  for (const line of raw.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || (/^model\b/i.test(clean) && !clean.includes("\t"))) continue;
    const [idPart, labelPart] = clean.split("\t");
    const id = idPart?.trim();
    if (!id || /\s/.test(id)) continue;
    const label = labelPart?.trim() || id;
    const m = AGY_EFFORT_SUFFIX_RE.exec(id);
    if (m?.[1] && m[2]) {
      const stem = m[1].toLowerCase();
      const effort = m[2].toLowerCase();
      let map = groups.get(stem);
      if (!map) {
        map = new Map();
        groups.set(stem, map);
      }
      if (!map.has(effort)) map.set(effort, id);
      entries.push({ id, label, stem });
    } else {
      entries.push({ id, label });
    }
  }

  return entries.map((e) => {
    const stemKey = e.stem ?? e.id.toLowerCase();
    const siblingMap = groups.get(stemKey);
    if (siblingMap && siblingMap.size > 0) {
      const thinkingLevels = AGY_EFFORT_ORDER.filter((lvl) => siblingMap.has(lvl));
      const effortModelMap: Partial<Record<AgentThinkingLevel, string>> = {};
      for (const lvl of thinkingLevels) {
        const target = siblingMap.get(lvl);
        if (target) effortModelMap[lvl] = target;
      }
      return {
        id: e.id,
        label: e.label,
        provider: "antigravity",
        reasoning: thinkingLevels.length > 0,
        ...(thinkingLevels.length > 0 ? { thinkingLevels: [...thinkingLevels], effortModelMap } : {}),
        source: "catalog",
      };
    }

    if (entries.length >= 3) {
      return {
        id: e.id,
        label: e.label,
        provider: "antigravity",
        reasoning: false,
        source: "catalog",
      };
    }

    const inferred = inferModelThinkingLevels("antigravity", e.id);
    return {
      id: e.id,
      label: e.label,
      provider: "antigravity",
      reasoning: inferred.length > 0,
      ...(inferred.length > 0 ? { thinkingLevels: inferred } : {}),
      source: "catalog",
    };
  });
}

function parseContextTokenUnit(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = /^(\d+(?:\.\d+)?)([km])$/i.exec(raw.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.round(n * (m[2]!.toLowerCase() === "m" ? 1_000_000 : 1_000));
}

/** Parses `pi --list-models` tabular output cleanly. */
export function parsePiModelsText(raw: string): AgentModelOption[] {
  const out: AgentModelOption[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^provider\s+model\b/i.test(trimmed) || /^[-─]+$/.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 2) continue;
    const [provider, model, contextCol, _maxOut, thinkingCol] = cols;
    if (!provider || !model) continue;
    const id = model.includes("/") ? model : `${provider}/${model}`;
    const contextWindow = parseContextTokenUnit(contextCol);
    const reasoning = thinkingCol ? thinkingCol.toLowerCase() === "yes" : undefined;
    out.push({
      id,
      label: model,
      provider,
      ...(contextWindow ? { contextWindow } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      source: "catalog",
    });
  }
  return out;
}
