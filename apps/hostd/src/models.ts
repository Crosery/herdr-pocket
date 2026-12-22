import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { chooseOpenCodeModel, chooseVisible } from "./modelPicker.ts";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  OMP_MODEL_ROLES,
  getBuiltinSlashCommands,
  isKnownAgentHarness,
  buildHarnessSwitchCommands,
  clampThinkingLevel,
  extractModelExplicitEffort,
  inferAgentModelAndThinking,
  inferModelThinkingLevels,
  isCommandErrorOutput,
  isNonReasoningModelName,
  isPlausibleModelId,
  normalizeSwitchHarness,
  parseTerminalModelAndThinking,
  resolveThinkingLevelsForModel,
  sameModelId,
  sanitizePlausibleModelId,
  refinesCodexFamily,
  stripModelEffortSuffix,
  type Agent,
  type AgentModelOption,
  type AgentModelsResult,
  type AgentThinkingLevel,
  type LaunchOption,
  type OmpModelRole,
} from "@herdr-pocket/protocol";
import {
  findPrograms,
  LAUNCHERS,
  launcherLaunchCapabilities,
  normalizeLaunchEffortForCli,
  SAFE_RESOLVED_MODEL_ID_RE,
  validateLaunchModelSpec,
} from "./create.ts";
import { readAcpCatalogDiskCache, resolveAcpCatalogCachePath } from "./acpAssistantRunner.ts";
import { endsInPanel } from "./hc.ts";
import { harnessId, readCodexSessionTurn, readJsonlModelAndThinkingTail } from "./uniflo.ts";

const execFileAsync = promisify(execFile);

const CATALOG_CACHE_MS = 5 * 60_000;
const CLI_FAIL_COOLDOWN_MS = 60_000;
const BRAIN_DIR_CACHE_MS = 15_000;
const OMP_CLI_TIMEOUT_MS = 4_000;
/** Freshness window for SWR-cached `uniflo.recentModels()` lookups inside `getAgentModels`. */
const RECENT_MODELS_SWR_TTL_MS = 60_000;
/** Max wait budget on a cold `uniflo.recentModels()` query before serving fast local/catalog data while refreshing in the background. */
const RECENT_MODELS_COLD_BUDGET_MS = 20;
const MAX_MODELS = 500;
const SESSION_TAIL_BYTES = 128 * 1024;
const cliCatalogCache = new Map<string, { at: number; models: AgentModelOption[] }>();
const cliCatalogInflight = new Map<string, Promise<AgentModelOption[]>>();
const cliCatalogFailUntil = new Map<string, number>();
const acpDiskCatalogCache = new Map<string, { fileKey: string; models: AgentModelOption[] }>();
let recentModelsSwrCache = new WeakMap<ModelsUnifloLike, Map<string, { at: number; models: string[] }>>();
let recentModelsSwrInflight = new WeakMap<ModelsUnifloLike, Map<string, Promise<string[]>>>();
let brainDirCache: { root: string; at: number; dirs: string[] } | null = null;
let ompRefreshInflight: Promise<AgentModelOption[]> | null = null;

function normHarnessKey(raw: string): string {
  return normalizeSwitchHarness((harnessId(raw) ?? raw).trim());
}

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

function stripYamlScalar(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if ((s.startsWith('"') && s.length >= 2) || (s.startsWith("'") && s.length >= 2)) {
    const q = s[0]!;
    const end = s.indexOf(q, 1);
    if (end > 0) return s.slice(1, end).trim();
  }
  const commentIdx = s.search(/\s+#/);
  return (commentIdx >= 0 ? s.slice(0, commentIdx) : s).trim();
}

function parseYamlInlineArray(raw: string): string[] | undefined {
  const s = stripYamlScalar(raw);
  if (!s.startsWith("[") || !s.endsWith("]")) return undefined;
  const inner = s.slice(1, -1).trim();
  if (!inner) return undefined;
  const items = inner
    .split(",")
    .map((p) => stripYamlScalar(p).toLowerCase())
    .filter(Boolean);
  return items.length ? items : undefined;
}

/**
 * Parses non-secret model entries (`provider`, `id`, `name`, `contextWindow`, `reasoning`, `thinking.efforts` / `thinking`)
 * from `~/.omp/agent/models.yml`. Never reads or emits `auth`, `apiKey`, `token`, `secret`, `headers`, or URLs.
 */
export function parseOmpModelsYml(raw: string): AgentModelOption[] {
  interface Draft {
    id?: string;
    name?: string;
    kind?: string;
    contextWindow?: number;
    reasoning?: boolean;
    thinkingLevels?: string[];
  }

  const out: AgentModelOption[] = [];
  let inProviders = false;
  let providerIndent = -1;
  let currentProvider = "";
  let inModels = false;
  let modelsIndent = -1;
  let itemIndent = -1;
  let draft: Draft | null = null;
  let inThinking = false;
  let thinkingIndent = -1;
  let inEfforts = false;
  let effortsIndent = -1;
  let ignoredIndent = -1;

  const flush = () => {
    if (!draft || !currentProvider) {
      draft = null;
      return;
    }
    if (draft.kind && draft.kind !== "chat") {
      draft = null;
      return;
    }
    const rawId = draft.id?.trim();
    if (!rawId) {
      draft = null;
      return;
    }
    const prefix = `${currentProvider}/`;
    const id = rawId.startsWith(prefix) ? rawId : `${prefix}${rawId}`;
    const label = draft.name?.trim() || rawId;
    const thinkingLevels = draft.reasoning === false ? undefined : draft.thinkingLevels;
    out.push({
      id,
      label,
      provider: currentProvider,
      ...(draft.contextWindow ? { contextWindow: draft.contextWindow } : {}),
      ...(draft.reasoning !== undefined ? { reasoning: draft.reasoning } : {}),
      ...(thinkingLevels?.length ? { thinkingLevels } : {}),
      source: "catalog",
    });
    draft = null;
  };

  const applyDraftProp = (key: string, valRaw: string, indent: number) => {
    if (!draft) return;
    const val = stripYamlScalar(valRaw);
    switch (key) {
      case "id":
        if (val) draft.id = val;
        return;
      case "name":
        if (val) draft.name = val;
        return;
      case "kind":
        if (val) draft.kind = val.toLowerCase();
        return;
      case "contextWindow": {
        const n = Number(val);
        if (Number.isFinite(n) && n > 0) draft.contextWindow = Math.round(n);
        return;
      }
      case "reasoning": {
        const low = val.toLowerCase();
        if (low === "true") draft.reasoning = true;
        else if (low === "false") draft.reasoning = false;
        return;
      }
      case "thinking": {
        const inline = parseYamlInlineArray(valRaw);
        if (inline) {
          draft.thinkingLevels = inline;
        } else if (!val) {
          inThinking = true;
          thinkingIndent = indent;
          inEfforts = false;
          effortsIndent = -1;
        } else {
          draft.thinkingLevels = undefined;
        }
        return;
      }
      default:
        // Intentionally ignore non-whitelisted keys (including cost, input, auth, apiKey, token, secret, headers).
        if (!val) ignoredIndent = indent;
    }
  };

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.search(/\S/);

    if (indent === 0) {
      flush();
      inModels = false;
      inThinking = false;
      inEfforts = false;
      ignoredIndent = -1;
      currentProvider = "";
      providerIndent = -1;
      inProviders = /^providers\s*:\s*(?:#.*)?$/.test(trimmed);
      continue;
    }

    if (!inProviders) continue;

    if (providerIndent === -1) providerIndent = indent;
    if (indent === providerIndent) {
      flush();
      inModels = false;
      inThinking = false;
      inEfforts = false;
      ignoredIndent = -1;
      const pm = /^([A-Za-z0-9._-]+|"[^"]+"|'[^']+')\s*:\s*(?:#.*)?$/.exec(trimmed);
      currentProvider = pm ? stripYamlScalar(pm[1]!) : "";
      continue;
    }

    if (!currentProvider) continue;

    if (inModels && indent <= modelsIndent && !trimmed.startsWith("-")) {
      flush();
      inModels = false;
      inThinking = false;
      inEfforts = false;
      ignoredIndent = -1;
    }

    if (!inModels) {
      const mm = /^models\s*:\s*(.*)$/.exec(trimmed);
      if (mm && !stripYamlScalar(mm[1] ?? "")) {
        inModels = true;
        modelsIndent = indent;
        itemIndent = -1;
      }
      continue;
    }

    const listMatch = /^-\s*(.*)$/.exec(trimmed);
    if (listMatch && (itemIndent === -1 || indent === itemIndent)) {
      flush();
      itemIndent = indent;
      draft = {};
      inThinking = false;
      thinkingIndent = -1;
      inEfforts = false;
      effortsIndent = -1;
      ignoredIndent = -1;
      const rest = listMatch[1]!.trim();
      if (rest && !rest.startsWith("#")) {
        const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rest);
        if (kv) applyDraftProp(kv[1]!, kv[2] ?? "", indent + 2);
      }
      continue;
    }

    if (!draft) continue;

    if (inThinking && indent <= thinkingIndent) {
      inThinking = false;
      inEfforts = false;
      effortsIndent = -1;
    }
    if (inEfforts && indent <= effortsIndent && !trimmed.startsWith("-")) {
      inEfforts = false;
    }
    if (ignoredIndent !== -1 && indent <= ignoredIndent) {
      ignoredIndent = -1;
    }

    if (inThinking) {
      if (listMatch) {
        const item = stripYamlScalar(listMatch[1] ?? "").toLowerCase();
        if (item) {
          draft.thinkingLevels ??= [];
          if (!draft.thinkingLevels.includes(item)) draft.thinkingLevels.push(item);
        }
        continue;
      }
      const em = /^efforts\s*:\s*(.*)$/.exec(trimmed);
      if (em) {
        const inline = parseYamlInlineArray(em[1] ?? "");
        if (inline) {
          draft.thinkingLevels = inline;
        } else if (!stripYamlScalar(em[1] ?? "")) {
          inEfforts = true;
          effortsIndent = indent;
        }
        continue;
      }
      continue;
    }

    if (ignoredIndent !== -1) continue;

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (kv) applyDraftProp(kv[1]!, kv[2] ?? "", indent);
  }

  flush();
  return out.slice(0, MAX_MODELS);
}

/** Reads non-secret model definitions from `~/.omp/agent/models.yml` if present. */
export function readOmpModelsYml(homeDir = homedir()): AgentModelOption[] {
  const p = join(homeDir, ".omp", "agent", "models.yml");
  if (!existsSync(p)) return [];
  try {
    return parseOmpModelsYml(readFileSync(p, "utf8"));
  } catch {
    return [];
  }
}

const AGY_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const AGY_EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;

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

/** Parses `opencode models` line-by-line `<provider>/<model>` output. */
export function parseOpencodeModelsText(raw: string): AgentModelOption[] {
  const out: AgentModelOption[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const id = line.trim();
    if (!id || /\s/.test(id) || id.startsWith("#")) continue;
    const slash = id.indexOf("/");
    const provider = slash > 0 ? id.slice(0, slash) : "opencode";
    const label = slash > 0 ? id.slice(slash + 1) : id;
    out.push({ id, label, provider, source: "catalog" });
  }
  return out;
}

async function cachedCliCatalog(
  key: string,
  loader: () => Promise<AgentModelOption[]>,
  opts?: { backgroundIfColdMs?: number },
): Promise<AgentModelOption[]> {
  const cached = cliCatalogCache.get(key);
  if (cached && Date.now() - cached.at < CATALOG_CACHE_MS) return cached.models;
  const failUntil = cliCatalogFailUntil.get(key) ?? 0;
  if (Date.now() < failUntil) return cached?.models ?? [];

  let p = cliCatalogInflight.get(key);
  if (!p) {
    p = loader()
      .then((raw) => raw.slice(0, MAX_MODELS))
      .catch(() => [] as AgentModelOption[])
      .then((models) => {
        if (models.length > 0) {
          cliCatalogCache.set(key, { at: Date.now(), models });
          cliCatalogFailUntil.delete(key);
        } else {
          cliCatalogFailUntil.set(key, Date.now() + CLI_FAIL_COOLDOWN_MS);
        }
        return models;
      })
      .finally(() => {
        cliCatalogInflight.delete(key);
      });
    cliCatalogInflight.set(key, p);
  }

  // SWR: when a warm (expired) catalog is already cached, return it immediately while refreshing in the background.
  if (cached && cached.models.length > 0 && (opts?.backgroundIfColdMs ?? 0) > 0) {
    return cached.models;
  }

  const budgetMs = opts?.backgroundIfColdMs ?? 0;
  if (budgetMs > 0) {
    let timer: NodeJS.Timeout | undefined;
    const raced = await Promise.race([
      p,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (raced !== null) {
      return raced.length ? raced : (cached?.models ?? []);
    }
    return cached?.models ?? [];
  }

  const models = await p;
  return models.length ? models : (cached?.models ?? []);
}

async function loadOmpCliCatalogOnce(): Promise<AgentModelOption[]> {
  const found = await findPrograms(["omp"]);
  const bin = found.get("omp");
  if (!bin) return [];
  // Keep extensions enabled so custom providers appear; fall back to --no-extensions only on fast non-timeout errors.
  try {
    const { stdout } = await execFileAsync(bin, ["models", "--json"], {
      timeout: OMP_CLI_TIMEOUT_MS,
      maxBuffer: 6 * 1024 * 1024,
    });
    const parsed = parseOmpModelsJson(stdout);
    if (parsed.length) return parsed;
  } catch (err) {
    const e = err as { killed?: boolean; signal?: string | null };
    if (e?.killed || e?.signal) return [];
  }
  try {
    const { stdout } = await execFileAsync(bin, ["models", "--json", "--no-extensions"], {
      timeout: OMP_CLI_TIMEOUT_MS,
      maxBuffer: 6 * 1024 * 1024,
    });
    return parseOmpModelsJson(stdout);
  } catch {
    return [];
  }
}

function refreshOmpCatalogBackground(): Promise<AgentModelOption[]> {
  if (ompRefreshInflight) return ompRefreshInflight;
  ompRefreshInflight = loadOmpCliCatalogOnce()
    .then((models) => {
      if (models.length > 0) {
        cliCatalogCache.set("omp", { at: Date.now(), models });
      }
      return models;
    })
    .catch(() => [])
    .finally(() => {
      ompRefreshInflight = null;
    });
  return ompRefreshInflight;
}

async function getOmpCatalog(): Promise<AgentModelOption[]> {
  return cachedCliCatalog("omp", loadOmpCliCatalogOnce, { backgroundIfColdMs: 250 });
}

async function getPiCatalog(): Promise<AgentModelOption[]> {
  const piList = await cachedCliCatalog(
    "pi",
    async () => {
      const found = await findPrograms(["pi"]);
      const bin = found.get("pi");
      if (!bin) return [];
      const { stdout } = await execFileAsync(bin, ["--list-models"], {
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return parsePiModelsText(stdout);
    },
    { backgroundIfColdMs: 250 },
  );
  return piList.length ? piList : getOmpCatalog();
}

async function getAgyCatalog(): Promise<AgentModelOption[]> {
  return cachedCliCatalog(
    "antigravity",
    async () => {
      const found = await findPrograms(["agy"]);
      const bin = found.get("agy");
      if (!bin) return [];
      const { stdout } = await execFileAsync(bin, ["models"], {
        timeout: 8000,
        maxBuffer: 1024 * 1024,
      });
      return parseAgyModelsText(stdout);
    },
    { backgroundIfColdMs: 250 },
  );
}

async function getOpencodeCatalog(): Promise<AgentModelOption[]> {
  return cachedCliCatalog(
    "opencode",
    async () => {
      const found = await findPrograms(["opencode", "kilo"]);
      const bin = found.get("opencode") ?? found.get("kilo");
      if (!bin) return [];
      const { stdout } = await execFileAsync(bin, ["models"], {
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      return parseOpencodeModelsText(stdout);
    },
    { backgroundIfColdMs: 250 },
  );
}

function splitModelAndEffort(raw: string): { id: string; effort?: string } {
  const trimmed = raw.trim();
  const base = stripModelEffortSuffix(trimmed);
  if (base !== trimmed && trimmed.length > base.length + 1) {
    return { id: base, effort: trimmed.slice(base.length + 1).toLowerCase() };
  }
  return { id: trimmed };
}

function extractYamlTrailingComment(valRaw: string): string {
  const s = valRaw.trimStart();
  if (!s) return "";
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0]!;
    const end = s.indexOf(q, 1);
    if (end > 0) {
      const rest = s.slice(end + 1);
      const cm = /^(\s+#.*)$/.exec(rest);
      return cm?.[1] ?? "";
    }
  }
  const idx = s.search(/\s+#/);
  return idx >= 0 ? s.slice(idx) : "";
}

function formatYamlScalar(val: string): string {
  if (/[:]\s|[#'"\[\]{}]|^[-*&!%@?]|\s$/.test(val) || /^\s/.test(val)) {
    return JSON.stringify(val);
  }
  return val;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseOmpConfigYmlRaw(raw: string): {
  modelRoles: Record<string, string>;
  models: AgentModelOption[];
  defaultModel?: string;
  defaultThinking?: string;
} {
  const models: AgentModelOption[] = [];
  const modelRoles: Record<string, string> = {};
  let defaultModel: string | undefined;
  let defaultThinking: string | undefined;

  const thinkMatch = /^\s*defaultThinkingLevel\s*:\s*([^\r\n]+)/m.exec(raw);
  if (thinkMatch?.[1]) {
    const cleanThink = stripYamlScalar(thinkMatch[1]).toLowerCase();
    if (cleanThink) defaultThinking = cleanThink;
  }

  const lines = raw.split(/\r?\n/);
  let inRoles = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^modelRoles\s*:\s*(?:#.*)?$/.test(trimmed) && /^\S/.test(line)) {
      inRoles = true;
      continue;
    }
    if (inRoles) {
      if (/^\S/.test(line)) {
        inRoles = false;
        continue;
      }
      const m = /^\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!m) continue;
      const role = m[1]!;
      const scalar = stripYamlScalar(m[2] ?? "");
      if (!scalar) continue;
      modelRoles[role] = scalar;
      const { id, effort } = splitModelAndEffort(scalar);
      if (!id) continue;
      const provider = id.includes("/") ? id.split("/")[0] : "omp";
      if (role === "default" && !defaultModel) {
        defaultModel = id;
        if (!defaultThinking && effort) defaultThinking = effort;
      }
      models.push({ id, label: id, provider, source: "recent" });
    }
  }

  return { modelRoles, models, defaultModel, defaultThinking };
}

/**
 * Safely updates `modelRoles.<slot>` in `~/.omp/agent/config.yml`, preserving all other keys,
 * comments, blank lines, and indentation.
 */
export function updateOmpRoleModel(
  homeDir: string,
  roleSlot: OmpModelRole,
  modelId: string,
): Record<string, string> {
  if (!OMP_MODEL_ROLES.includes(roleSlot)) {
    throw new Error(`不支持的 OMP 角色槽位：${roleSlot}`);
  }
  const cleanModel = modelId.trim();
  if (!cleanModel || /[\r\n]/.test(cleanModel)) {
    throw new Error("角色模型 ID 无效");
  }

  const ymlPath = join(homeDir, ".omp", "agent", "config.yml");
  mkdirSync(dirname(ymlPath), { recursive: true });
  const formatted = formatYamlScalar(cleanModel);

  if (!existsSync(ymlPath)) {
    const content = `modelRoles:\n  ${roleSlot}: ${formatted}\n`;
    writeFileSync(ymlPath, content, "utf8");
    return { [roleSlot]: cleanModel };
  }

  const raw = readFileSync(ymlPath, "utf8");
  if (!raw.trim()) {
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const content = `modelRoles:${eol}  ${roleSlot}: ${formatted}${eol}`;
    writeFileSync(ymlPath, content, "utf8");
    return { [roleSlot]: cleanModel };
  }

  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = raw.endsWith("\n");
  const lines = raw.split(/\r?\n/);
  if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let rolesHeaderIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^modelRoles\s*:\s*(?:\{\s*\}\s*)?(?:#.*)?$/.test(line)) {
      rolesHeaderIdx = i;
      break;
    }
  }

  if (rolesHeaderIdx >= 0) {
    const headerLine = lines[rolesHeaderIdx]!;
    if (/^modelRoles\s*:\s*\{\s*\}/.test(headerLine)) {
      const commentIdx = headerLine.indexOf("#");
      const comment = commentIdx >= 0 ? ` ${headerLine.slice(commentIdx)}` : "";
      lines[rolesHeaderIdx] = `modelRoles:${comment}`;
    }

    let childIndent = "  ";
    let sawChildIndent = false;
    let lastEntryIdx = rolesHeaderIdx;
    let replaced = false;
    const slotRe = new RegExp(`^([ \\t]+)${escapeRegExp(roleSlot)}(\\s*:\\s*)(.*)$`);

    for (let i = rolesHeaderIdx + 1; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (/^\S/.test(line)) break;

      const indentMatch = /^([ \t]+)/.exec(line);
      if (indentMatch && !sawChildIndent) {
        childIndent = indentMatch[1]!;
        sawChildIndent = true;
      }
      lastEntryIdx = i;

      const rm = slotRe.exec(line);
      if (rm) {
        const trailing = extractYamlTrailingComment(rm[3] ?? "");
        lines[i] = `${rm[1]}${roleSlot}: ${formatted}${trailing}`;
        replaced = true;
        break;
      }
    }

    if (!replaced) {
      lines.splice(lastEntryIdx + 1, 0, `${childIndent}${roleSlot}: ${formatted}`);
    }
  } else {
    if (lines.length > 0 && lines[lines.length - 1]!.trim() !== "") {
      lines.push("");
    }
    lines.push("modelRoles:");
    lines.push(`  ${roleSlot}: ${formatted}`);
  }

  const next = `${lines.join(eol)}${hadTrailingNewline ? eol : ""}`;
  writeFileSync(ymlPath, next, "utf8");
  return parseOmpConfigYmlRaw(next).modelRoles;
}

interface OmpLocalConfigResult {
  models: AgentModelOption[];
  modelRoles: Record<string, string>;
  defaultModel?: string;
  defaultThinking?: string;
}

const ompLocalConfigCache = new Map<string, { ymlKey: string; dbKey: string; value: OmpLocalConfigResult }>();

function statFileCacheKey(p: string): string {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "missing";
  }
}

/** Reads `~/.omp/agent/config.yml` modelRoles + defaultThinkingLevel and `~/.omp/agent/agent.db` MRU selectors. */
export async function readOmpLocalConfig(homeDir = homedir()): Promise<OmpLocalConfigResult> {
  const ymlPath = join(homeDir, ".omp", "agent", "config.yml");
  const dbPath = join(homeDir, ".omp", "agent", "agent.db");
  const cacheKey = resolve(homeDir);
  const ymlKey = statFileCacheKey(ymlPath);
  const dbKey = statFileCacheKey(dbPath);
  const hit = ompLocalConfigCache.get(cacheKey);
  if (hit && hit.ymlKey === ymlKey && hit.dbKey === dbKey) {
    return {
      models: [...hit.value.models],
      modelRoles: { ...hit.value.modelRoles },
      defaultModel: hit.value.defaultModel,
      defaultThinking: hit.value.defaultThinking,
    };
  }

  const models: AgentModelOption[] = [];
  let modelRoles: Record<string, string> = {};
  let defaultModel: string | undefined;
  let defaultThinking: string | undefined;

  if (ymlKey !== "missing") {
    try {
      const parsed = parseOmpConfigYmlRaw(readFileSync(ymlPath, "utf8"));
      modelRoles = parsed.modelRoles;
      defaultModel = parsed.defaultModel;
      defaultThinking = parsed.defaultThinking;
      models.push(...parsed.models);
    } catch {
      /* ignore invalid yml */
    }
  }

  if (dbKey !== "missing") {
    try {
      const mod = await import("node:sqlite").catch(() => null);
      if (mod?.DatabaseSync) {
        const db = new mod.DatabaseSync(dbPath, { readOnly: true });
        try {
          const rows = db.prepare("SELECT model_key FROM model_usage ORDER BY last_used_at DESC LIMIT 60").all() as Array<{ model_key?: unknown }>;
          for (const row of rows) {
            if (typeof row.model_key !== "string" || !row.model_key.trim()) continue;
            const { id } = splitModelAndEffort(row.model_key);
            if (!id) continue;
            const provider = id.includes("/") ? id.split("/")[0] : "omp";
            models.push({ id, label: id, provider, source: "recent" });
          }
        } finally {
          db.close();
        }
      }
    } catch {
      /* ignore sqlite unavailability or lock */
    }
  }

  const value: OmpLocalConfigResult = { models, modelRoles, defaultModel, defaultThinking };
  if (ompLocalConfigCache.size >= 32 && !ompLocalConfigCache.has(cacheKey)) {
    const oldest = ompLocalConfigCache.keys().next().value;
    if (oldest !== undefined) ompLocalConfigCache.delete(oldest);
  }
  ompLocalConfigCache.set(cacheKey, { ymlKey, dbKey, value });
  return {
    models: [...value.models],
    modelRoles: { ...value.modelRoles },
    defaultModel: value.defaultModel,
    defaultThinking: value.defaultThinking,
  };
}

/** Reads only non-secret model ID and default thinking-level strings from local harness settings files. */
const LOCAL_CONFIGURED_CACHE_MS = 15_000;
const localConfiguredCache = new Map<
  string,
  {
    at: number;
    value: {
      models: AgentModelOption[];
      thinkingByHarness: Record<string, string>;
      claudeCapabilities: Record<string, string[]>;
    };
  }
>();

export function readLocalConfiguredModels(homeDir = homedir()): AgentModelOption[] {
  return readLocalConfiguredDetails(homeDir).models;
}

function parseClaudeModelCapabilities(
  raw: unknown,
  fallbackModels: readonly unknown[] = [],
): Record<string, string[]> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  const map: Record<string, string[]> = {};
  const parseFlags = (flagStr: string): string[] | null => {
    const flags = flagStr
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!flags.length) return null;
    if (flags.includes("effort") || flags.includes("xhigh_effort") || flags.includes("max_effort")) {
      const levels = ["low", "medium", "high"];
      if (flags.includes("xhigh_effort")) levels.push("xhigh");
      if (flags.includes("max_effort")) levels.push("max");
      return levels;
    }
    return null;
  };
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      const modelId = stripModelEffortSuffix(trimmed.slice(0, eq).trim())
        .replace(/\[(?:\d+(?:\.\d+)?[kmg])\]$/i, "")
        .toLowerCase();
      const levels = parseFlags(trimmed.slice(eq + 1));
      if (modelId && levels) {
        map[modelId] = levels;
      }
      continue;
    }
    // Bare flag list (`effort,xhigh_effort,max_effort`) applies to the configured Claude model(s).
    const bareLevels = parseFlags(trimmed);
    if (bareLevels) {
      for (const fm of fallbackModels) {
        if (typeof fm !== "string" || !fm.trim()) continue;
        const modelId = stripModelEffortSuffix(fm.trim())
          .replace(/\[(?:\d+(?:\.\d+)?[kmg])\]$/i, "")
          .toLowerCase();
        if (modelId && !map[modelId]) {
          map[modelId] = [...bareLevels];
        }
      }
    }
  }
  return map;
}

function lookupClaudeCapability(
  caps: Record<string, string[]>,
  modelId: string,
): string[] | undefined {
  const capKey = stripModelEffortSuffix(modelId).replace(/\[(?:\d+(?:\.\d+)?[kmg])\]$/i, "").toLowerCase();
  if (!capKey) return undefined;
  if (Object.hasOwn(caps, capKey)) return caps[capKey];
  const leaf = capKey.includes("/") ? capKey.slice(capKey.lastIndexOf("/") + 1) : capKey;
  if (!leaf) return undefined;
  if (leaf !== capKey && Object.hasOwn(caps, leaf)) return caps[leaf];
  let matched: string[] | undefined;
  for (const [k, v] of Object.entries(caps)) {
    const kLeaf = k.includes("/") ? k.slice(k.lastIndexOf("/") + 1) : k;
    if (kLeaf !== leaf) continue;
    if (!matched) {
      matched = v;
    } else if (matched.length !== v.length || matched.some((lvl, idx) => lvl !== v[idx])) {
      return undefined;
    }
  }
  return matched;
}

function readLocalConfiguredDetails(homeDir = homedir()): {
  models: AgentModelOption[];
  thinkingByHarness: Record<string, string>;
  claudeCapabilities: Record<string, string[]>;
} {
  const cacheKey = resolve(homeDir);
  const cached = localConfiguredCache.get(cacheKey);
  if (cached && Date.now() - cached.at < LOCAL_CONFIGURED_CACHE_MS) {
    return cached.value;
  }
  const out: AgentModelOption[] = [];
  const thinkingByHarness: Record<string, string> = {};
  let claudeCapabilities: Record<string, string[]> = {};

  const claudeSettings = join(homeDir, ".claude", "settings.json");
  if (existsSync(claudeSettings)) {
    try {
      const json = JSON.parse(readFileSync(claudeSettings, "utf8")) as Record<string, unknown>;
      const env = (json.env && typeof json.env === "object" ? json.env : {}) as Record<string, unknown>;
      claudeCapabilities = parseClaudeModelCapabilities(env.CLAUDE_CODE_MODEL_CAPABILITIES, [
        json.model,
        env.ANTHROPIC_MODEL,
      ]);
      if (typeof json.effortLevel === "string" && json.effortLevel.trim()) {
        thinkingByHarness.claude = json.effortLevel.trim().toLowerCase();
      }
      const seenClaudeIds = new Set<string>();
      const pushClaudeModel = (rawId: unknown, rawLabel?: unknown) => {
        if (typeof rawId !== "string") return;
        const id = rawId.trim();
        if (!id || /^sk-|^https?:\/\//i.test(id)) return;
        const low = id.toLowerCase();
        if (seenClaudeIds.has(low)) return;
        seenClaudeIds.add(low);
        const capLevels = lookupClaudeCapability(claudeCapabilities, id);
        const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : id;
        out.push({
          id,
          label,
          provider: "claude",
          ...(capLevels?.length ? { reasoning: true, thinkingLevels: capLevels } : {}),
          source: "catalog",
        });
      };
      const keys = [
        json.model,
        env.ANTHROPIC_MODEL,
        env.ANTHROPIC_SMALL_FAST_MODEL,
        env.ANTHROPIC_DEFAULT_OPUS_MODEL,
        env.ANTHROPIC_DEFAULT_SONNET_MODEL,
        env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
        env.ANTHROPIC_DEFAULT_FABLE_MODEL,
      ];
      for (const v of keys) pushClaudeModel(v);
      const picker = json.modelPicker && typeof json.modelPicker === "object" ? (json.modelPicker as Record<string, unknown>) : null;
      if (Array.isArray(picker?.options)) {
        for (const item of picker.options) {
          if (typeof item === "string") {
            pushClaudeModel(item);
          } else if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            pushClaudeModel(rec.model ?? rec.id, rec.label);
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  const codexCatalogFiles: string[] = [];
  const codexToml = join(homeDir, ".codex", "config.toml");
  if (existsSync(codexToml)) {
    try {
      const raw = readFileSync(codexToml, "utf8");
      const m = /^\s*model\s*=\s*["']([^"'\n]+)["']/m.exec(raw);
      if (m?.[1]?.trim()) {
        out.push({ id: m[1].trim(), label: m[1].trim(), provider: "codex", source: "catalog" });
      }
      const e = /^\s*model_reasoning_effort\s*=\s*["']([^"'\n]+)["']/m.exec(raw);
      if (e?.[1]?.trim()) {
        thinkingByHarness.codex = e[1].trim().toLowerCase();
      }
      const cat = /^\s*model_catalog_json\s*=\s*["']([^"'\n]+)["']/m.exec(raw);
      if (cat?.[1]?.trim()) {
        const catPath = cat[1].trim().startsWith("~/") ? join(homeDir, cat[1].trim().slice(2)) : cat[1].trim();
        codexCatalogFiles.push(catPath);
      }
    } catch {
      /* ignore */
    }
  }
  codexCatalogFiles.push(join(homeDir, ".codex", "models_cache.json"));
  const seenCodexSlugs = new Set<string>();
  for (const catFile of codexCatalogFiles) {
    if (!existsSync(catFile)) continue;
    try {
      const json = JSON.parse(readFileSync(catFile, "utf8")) as {
        models?: Array<{
          slug?: unknown;
          display_name?: unknown;
          default_reasoning_level?: unknown;
          supported_reasoning_levels?: Array<{ effort?: unknown }>;
        }>;
      };
      if (!Array.isArray(json?.models)) continue;
      for (const entry of json.models) {
        if (!entry || typeof entry !== "object") continue;
        const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
        if (!slug) continue;
        const slugKey = slug.toLowerCase();
        if (seenCodexSlugs.has(slugKey)) continue;
        seenCodexSlugs.add(slugKey);
        const label = typeof entry.display_name === "string" && entry.display_name.trim() ? entry.display_name.trim() : slug;
        const levels = Array.isArray(entry.supported_reasoning_levels)
          ? entry.supported_reasoning_levels
              .map((lv) => (typeof lv?.effort === "string" ? lv.effort.trim().toLowerCase() : ""))
              .filter(Boolean)
          : [];
        out.push({
          id: slug,
          label,
          provider: "codex",
          ...(levels.length > 0 ? { reasoning: true, thinkingLevels: [...new Set(levels)] } : {}),
          source: "catalog",
        });
      }
    } catch {
      /* ignore */
    }
  }

  const opencodeJson = join(homeDir, ".config", "opencode", "opencode.json");
  if (existsSync(opencodeJson)) {
    try {
      const json = JSON.parse(readFileSync(opencodeJson, "utf8")) as Record<string, unknown>;
      if (typeof json.model === "string" && json.model.trim()) {
        out.push({ id: json.model.trim(), label: json.model.trim(), provider: "opencode", source: "catalog" });
      }
    } catch {
      /* ignore */
    }
  }

  const geminiJson = join(homeDir, ".gemini", "settings.json");
  if (existsSync(geminiJson)) {
    try {
      const json = JSON.parse(readFileSync(geminiJson, "utf8")) as Record<string, any>;
      const modelName = typeof json?.model?.name === "string" ? json.model.name.trim() : typeof json?.model === "string" ? json.model.trim() : "";
      if (modelName) {
        out.push({ id: modelName, label: modelName, provider: "gemini", source: "catalog" });
      }
      const think = json?.thinkingConfig?.thinkingLevel;
      if (typeof think === "string" && think.trim()) {
        thinkingByHarness.gemini = think.trim().toLowerCase();
      }
    } catch {
      /* ignore */
    }
  }

  const piSettings = join(homeDir, ".pi", "agent", "settings.json");
  if (existsSync(piSettings)) {
    try {
      const json = JSON.parse(readFileSync(piSettings, "utf8")) as Record<string, unknown>;
      if (typeof json.defaultModel === "string" && json.defaultModel.trim()) {
        const prov = typeof json.defaultProvider === "string" && json.defaultProvider.trim() ? json.defaultProvider.trim() : "";
        const id = prov && !json.defaultModel.includes("/") ? `${prov}/${json.defaultModel.trim()}` : json.defaultModel.trim();
        out.push({ id, label: id, provider: "pi", source: "catalog" });
      }
      if (typeof json.defaultThinkingLevel === "string" && json.defaultThinkingLevel.trim()) {
        thinkingByHarness.pi = json.defaultThinkingLevel.trim().toLowerCase();
      }
    } catch {
      /* ignore */
    }
  }

  const hermesYaml = join(homeDir, ".hermes", "config.yaml");
  if (existsSync(hermesYaml)) {
    try {
      const raw = readFileSync(hermesYaml, "utf8");
      const m = /^\s*default\s*:\s*["']?([^\s"'#]+)["']?/m.exec(raw);
      if (m?.[1]?.trim()) {
        out.push({ id: m[1].trim(), label: m[1].trim(), provider: "hermes", source: "catalog" });
      }
      const r = /^\s*reasoning_effort\s*:\s*["']?([A-Za-z0-9_-]+)["']?/m.exec(raw);
      if (r?.[1]?.trim()) {
        thinkingByHarness.hermes = r[1].trim().toLowerCase();
      }
    } catch {
      /* ignore */
    }
  }

  const aiderConf = join(homeDir, ".aider.conf.yml");
  if (existsSync(aiderConf)) {
    try {
      const raw = readFileSync(aiderConf, "utf8");
      const m = /^\s*model\s*:\s*["']?([^\s"'#]+)["']?/m.exec(raw);
      if (m?.[1]?.trim()) {
        out.push({ id: m[1].trim(), label: m[1].trim(), provider: "aider", source: "catalog" });
      }
      const r = /^\s*reasoning-effort\s*:\s*["']?([A-Za-z0-9_-]+)["']?/m.exec(raw);
      if (r?.[1]?.trim()) {
        thinkingByHarness.aider = r[1].trim().toLowerCase();
      }
    } catch {
      /* ignore */
    }
  }

  // MiniMax Code (`mcode`): read ONLY non-secret defaultModel / defaultModelThinking scalars.
  const minimaxConf = join(homeDir, ".minimax", "config.yaml");
  if (existsSync(minimaxConf)) {
    try {
      const raw = readFileSync(minimaxConf, "utf8");
      const m = /^\s*defaultModel\s*:\s*["']?([^\s"'#]+)["']?/m.exec(raw);
      if (m?.[1]?.trim()) {
        out.push({ id: m[1].trim(), label: m[1].trim(), provider: "minimax", reasoning: true, source: "catalog" });
      }
      const t = /^\s*defaultModelThinking\s*:\s*["']?([A-Za-z0-9_-]+)["']?/m.exec(raw);
      if (t?.[1]?.trim() && t[1].trim().toLowerCase() !== "null") {
        thinkingByHarness.minimax = t[1].trim().toLowerCase();
      }
    } catch {
      /* ignore */
    }
  }

  // MiMo Code (`mimo`): read ONLY non-secret top-level model string.
  const mimoConf = join(homeDir, ".config", "mimocode", "mimocode.jsonc");
  if (existsSync(mimoConf)) {
    try {
      const raw = readFileSync(mimoConf, "utf8");
      const m = /"model"\s*:\s*"([^"\s]+)"/.exec(raw);
      if (m?.[1]?.trim()) {
        out.push({ id: m[1].trim(), label: m[1].trim(), provider: "xiaomi", reasoning: true, source: "catalog" });
      }
    } catch {
      /* ignore */
    }
  }

  const value = { models: out, thinkingByHarness, claudeCapabilities };
  localConfiguredCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

const FALLBACK_PRESETS: Record<string, AgentModelOption[]> = {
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
  ],
  antigravity: [
    { id: "gemini-helium", label: "Gemini Helium", provider: "google", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "gemini-4-neon", label: "Gemini Neon", provider: "google", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "gemini-4-carbon", label: "Gemini Carbon", provider: "google", reasoning: true, thinkingLevels: ["low", "medium", "high"], source: "catalog" },
    { id: "gemini-4-hydrogen", label: "Gemini Hydrogen", provider: "google", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", provider: "anthropic", reasoning: true, thinkingLevels: ["low", "medium", "high"], source: "catalog" },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", provider: "anthropic", reasoning: true, thinkingLevels: ["low", "medium", "high"], source: "catalog" },
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", provider: "google", source: "catalog" },
    { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", provider: "google", source: "catalog" },
    { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", provider: "google", source: "catalog" },
  ],
  dsh: [
    { id: "deepseek-chat", label: "DeepSeek Chat", provider: "deepseek", source: "catalog" },
    { id: "deepseek-reasoner", label: "DeepSeek Reasoner", provider: "deepseek", reasoning: true, source: "catalog" },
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
  codebuddy: [
    { id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "minimax-m4", label: "MiniMax-M4", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], source: "catalog" },
    { id: "minimax-m4-highspeed", label: "MiniMax-M4-Highspeed", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], source: "catalog" },
    { id: "glm-5.4", label: "GLM-5.4", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "glm-5.3", label: "GLM-5.3", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "glm-5.3-flash", label: "GLM-5.3-Flash", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "glm-5.2", label: "GLM-5.2", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "deepseek-v4-pro", label: "DeepSeek-V4-Pro", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "kimi-k3.1-pro", label: "Kimi-K3.1-Pro", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "kimi-k3-1", label: "Kimi-K3", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "kimi-k2.8-preview", label: "Kimi-K2.8-Preview", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "mimo-v2.6-pro", label: "Xiaomi MiMo-V2.6-Pro", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "step-5", label: "Step-5", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "medium", "high"], source: "catalog" },
    { id: "space-bunny", label: "Space-Bunny", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], source: "catalog" },
    { id: "minimax-m3.1-flash", label: "MiniMax-M3.1-Flash", provider: "codebuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], source: "catalog" },
    { id: "hy4std", label: "Hy4", provider: "codebuddy", reasoning: true, thinkingLevels: ["high"], source: "catalog" },
    { id: "hy4flash-free", label: "Hy4 flash", provider: "codebuddy", reasoning: true, thinkingLevels: ["high"], source: "catalog" },
    { id: "hy4flash", label: "Hy4 flash", provider: "codebuddy", reasoning: true, thinkingLevels: ["high"], source: "catalog" },
  ],
  workbuddy: [
    { id: "custom-local:claude-opus-5-5", label: "Claude Opus 5.5", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "minimax-m4", label: "MiniMax-M4", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], source: "catalog" },
    { id: "minimax-m4-highspeed", label: "MiniMax-M4-Highspeed", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], source: "catalog" },
    { id: "glm-5.4", label: "GLM-5.4", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "glm-5.3", label: "GLM-5.3", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "glm-5.3-flash", label: "GLM-5.3-Flash", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "glm-5.2", label: "GLM-5.2", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "deepseek-v4-pro", label: "DeepSeek-V4-Pro", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "kimi-k3.1-pro", label: "Kimi-K3.1-Pro", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "kimi-k3-1", label: "Kimi-K3", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "kimi-k2.8-preview", label: "Kimi-K2.8-Preview", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "high", "max"], source: "catalog" },
    { id: "mimo-v2.6-pro", label: "Xiaomi MiMo-V2.6-Pro", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
    { id: "step-5", label: "Step-5", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "medium", "high"], source: "catalog" },
    { id: "space-bunny", label: "Space-Bunny", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], source: "catalog" },
    { id: "minimax-m3.1-flash", label: "MiniMax-M3.1-Flash", provider: "workbuddy", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], source: "catalog" },
    { id: "hy4std", label: "Hy4", provider: "workbuddy", reasoning: true, thinkingLevels: ["high"], source: "catalog" },
    { id: "hy4flash-free", label: "Hy4 flash", provider: "workbuddy", reasoning: true, thinkingLevels: ["high"], source: "catalog" },
    { id: "hy4flash", label: "Hy4 flash", provider: "workbuddy", reasoning: true, thinkingLevels: ["high"], source: "catalog" },
  ],
};

export interface ModelsUnifloLike {
  recentModels(harness?: string): Promise<string[]>;
  sessionSourcePath?(sessionKey: string): Promise<string | undefined>;
}

export function clearModelsCacheForTest(): void {
  cliCatalogCache.clear();
  cliCatalogInflight.clear();
  cliCatalogFailUntil.clear();
  acpDiskCatalogCache.clear();
  localConfiguredCache.clear();
  ompLocalConfigCache.clear();
  sessionJsonlPathCache.clear();
  recentModelsSwrCache = new WeakMap();
  recentModelsSwrInflight = new WeakMap();
  brainDirCache = null;
  ompRefreshInflight = null;
}

const LAUNCHER_SUMMARY_MAX_MODELS = 12;
const ACP_DISK_HARNESS_ALIAS: Readonly<Record<string, string>> = {
  "cursor-agent": "cursor",
  agy: "antigravity",
  "claude-code": "claude",
  "oh-my-pi": "omp",
};

function acpDiskHarnessKey(launcherId: string): string {
  const clean = launcherId.trim().toLowerCase();
  if (Object.hasOwn(ACP_DISK_HARNESS_ALIAS, clean)) return ACP_DISK_HARNESS_ALIAS[clean]!;
  return normHarnessKey(clean) || clean;
}

/** Reads per-harness ACP disk catalog cache synchronously with stat-based memoization (0 subprocesses). */
export function readAcpDiskCatalogModelsSync(
  launcherId: string,
  env: NodeJS.ProcessEnv = process.env,
): AgentModelOption[] {
  const key = acpDiskHarnessKey(launcherId);
  if (!key || key === "shell") return [];
  const cachePath = resolveAcpCatalogCachePath(key, env);
  const fileKey = statFileCacheKey(cachePath);
  const memoKey = `${cachePath}\0${key}`;
  const hit = acpDiskCatalogCache.get(memoKey);
  if (hit && hit.fileKey === fileKey) {
    return hit.models;
  }
  if (fileKey === "missing") {
    acpDiskCatalogCache.set(memoKey, { fileKey, models: [] });
    return [];
  }
  const entry = readAcpCatalogDiskCache(key, env);
  const models: AgentModelOption[] = (entry?.models ?? []).map((m) => ({
    id: m.id,
    label: m.label || m.id,
    provider: key,
    ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
    ...(m.thinkingLevels?.length ? { thinkingLevels: [...m.thinkingLevels] } : {}),
    source: "catalog" as const,
  }));
  acpDiskCatalogCache.set(memoKey, { fileKey, models });
  return models;
}

/** Non-blocking synchronous model discovery across ACP disk cache, in-memory CLI cache, local configs, and fallback presets. */
export function readCachedHarnessModelsSync(
  launcherId: string,
  opts: { homeDir?: string; env?: NodeJS.ProcessEnv; maxItems?: number } = {},
): AgentModelOption[] {
  const hNorm = normHarnessKey(launcherId);
  if (!hNorm || hNorm === "shell") return [];
  const cap = Math.max(1, Math.min(opts.maxItems ?? MAX_MODELS, MAX_MODELS));
  const merged: AgentModelOption[] = [];
  const byLowId = new Map<string, number>();

  const push = (opt: AgentModelOption) => {
    const id = opt.id.trim();
    if (!id || !isPlausibleModelId(id)) return;
    const low = id.toLowerCase();
    const existingIdx = byLowId.get(low);
    if (existingIdx !== undefined) {
      const cur = merged[existingIdx]!;
      merged[existingIdx] = {
        ...cur,
        ...(cur.label === cur.id && opt.label && opt.label !== opt.id ? { label: opt.label } : {}),
        ...(!cur.thinkingLevels?.length && opt.thinkingLevels?.length ? { thinkingLevels: [...opt.thinkingLevels] } : {}),
        ...(!cur.effortModelMap && opt.effortModelMap ? { effortModelMap: opt.effortModelMap } : {}),
        ...(cur.reasoning === undefined && opt.reasoning !== undefined ? { reasoning: opt.reasoning } : {}),
      };
      return;
    }
    if (merged.length >= cap) return;
    byLowId.set(low, merged.length);
    merged.push({ ...opt, id });
  };

  for (const m of readAcpDiskCatalogModelsSync(launcherId, opts.env)) push(m);
  for (const m of cliCatalogCache.get(hNorm)?.models ?? []) push(m);
  const localCfg = readLocalConfiguredDetails(opts.homeDir);
  for (const m of localCfg.models) {
    if (!m.provider || normHarnessKey(m.provider) === hNorm) push(m);
  }
  if (hNorm === "omp") {
    for (const m of readOmpModelsYml(opts.homeDir)) push(m);
  }
  if (merged.length < 3) {
    for (const preset of FALLBACK_PRESETS[hNorm] ?? []) push(preset);
  }

  for (let i = 0; i < merged.length; i++) {
    const item = merged[i]!;
    if (item.thinkingLevels === undefined && item.reasoning !== false) {
      const levels = inferModelThinkingLevels(hNorm, item.id, { reasoning: item.reasoning });
      if (levels.length > 0) {
        merged[i] = { ...item, reasoning: item.reasoning ?? true, thinkingLevels: levels };
      } else if (isNonReasoningModelName(item.id)) {
        merged[i] = { ...item, reasoning: false };
      }
    }
  }
  return merged;
}

/** Compact non-blocking cached model list attached to `LaunchOption.models` inside `installedLaunchers()`. */
export function summarizeLauncherModelsSync(
  launcherId: string,
  opts: { homeDir?: string; env?: NodeJS.ProcessEnv; maxItems?: number } = {},
): NonNullable<LaunchOption["models"]> {
  const hNorm = normHarnessKey(launcherId);
  if (!hNorm || hNorm === "shell") return [];
  const full = readCachedHarnessModelsSync(launcherId, { ...opts, maxItems: MAX_MODELS });
  if (!full.length) return [];
  const limit = Math.max(1, opts.maxItems ?? LAUNCHER_SUMMARY_MAX_MODELS);
  const seen = new Set<string>();
  const out: NonNullable<LaunchOption["models"]> = [];

  // For Antigravity, surface deduplicated base families first so summaries don't crowd out distinct models with 4x effort variants.
  if (hNorm === "antigravity") {
    const basePresent = new Set<string>();
    for (const m of full) {
      if (!AGY_EFFORT_SUFFIX_RE.test(m.id)) basePresent.add(m.id.toLowerCase());
    }
    for (const m of full) {
      if (out.length >= limit) break;
      const suf = AGY_EFFORT_SUFFIX_RE.exec(m.id);
      if (suf?.[1] && basePresent.has(suf[1].toLowerCase())) continue;
      const key = m.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: m.id,
        ...(m.label && m.label !== m.id ? { label: m.label } : {}),
        ...(m.thinkingLevels?.length ? { thinkingLevels: [...m.thinkingLevels] } : {}),
      });
    }
    if (out.length > 0) return out;
  }

  for (const m of full) {
    if (out.length >= limit) break;
    const key = m.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: m.id,
      ...(m.label && m.label !== m.id ? { label: m.label } : {}),
      ...(m.thinkingLevels?.length ? { thinkingLevels: [...m.thinkingLevels] } : {}),
    });
  }
  return out;
}

const HUMAN_MODEL_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  antigravity: {
    helium: "gemini-helium",
    geminihelium: "gemini-helium",
    neon: "gemini-4-neon",
    geminineon: "gemini-4-neon",
    gemini4neon: "gemini-4-neon",
    carbon: "gemini-4-carbon",
    geminicarbon: "gemini-4-carbon",
    gemini4carbon: "gemini-4-carbon",
    hydrogen: "gemini-4-hydrogen",
    geminihydrogen: "gemini-4-hydrogen",
    gemini4hydrogen: "gemini-4-hydrogen",
    opus55: "claude-opus-5-5",
    claudeopus55: "claude-opus-5-5",
    sonnet55: "claude-sonnet-5-5",
    claudesonnet55: "claude-sonnet-5-5",
    orchestratorneon: "gemini-pro-orchestrator-neon",
    orchestratorcarbon: "gemini-pro-orchestrator",
    orchestrator: "gemini-pro-orchestrator",
  },
  claude: {
    opus55: "claude-opus-5-5",
    claudeopus55: "claude-opus-5-5",
    opus46: "claude-opus-4-6",
    claudeopus46: "claude-opus-4-6",
    sonnet5: "claude-sonnet-5",
    claudesonnet5: "claude-sonnet-5",
    sonnet46: "claude-sonnet-4-6",
    claudesonnet46: "claude-sonnet-4-6",
    haiku55: "claude-haiku-5-5",
    claudehaiku55: "claude-haiku-5-5",
    haiku45: "claude-haiku-4-5",
    claudehaiku45: "claude-haiku-4-5",
  },
  gemini: {
    gemini35pro: "gemini-3.5-pro",
    gemini38flash: "gemini-3.8-flash",
    gemini25pro: "gemini-2.5-pro",
  },
};

function normalizeHumanModelLabel(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[()[\]{}]+/g, " ")
    .replace(/[_/.-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compactModelKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Resolves human-friendly labels & aliases (e.g. `"Gemini Helium"`, `"Opus 5.5"`) against a launcher's catalog. */
export function resolveHumanModelAlias(
  launcherId: string,
  rawModel: string,
  catalog: readonly AgentModelOption[],
): { modelId: string; matchedCatalog: boolean; extractedEffort?: string } {
  const trimmed = rawModel.trim();
  const hNorm = normHarnessKey(launcherId);
  if (!trimmed) return { modelId: "", matchedCatalog: false };

  // 1. Exact case-insensitive catalog ID hit
  const exactId = catalog.find((m) => m.id.toLowerCase() === trimmed.toLowerCase());
  if (exactId) return { modelId: exactId.id, matchedCatalog: true };

  // 2. Fast structural catalog match (provider/leaf/speed tier)
  if (!/\s/.test(trimmed)) {
    const structHit = findCatalogMatch(trimmed, catalog);
    if (structHit) return { modelId: structHit.id, matchedCatalog: true };
  }

  // 3. Exact normalized label or compact key match (prefer non-suffixed base model when multiple match)
  const normQ = normalizeHumanModelLabel(trimmed);
  const compactQ = compactModelKey(trimmed);
  const isSuffixedId = (id: string) => hNorm === "antigravity" && AGY_EFFORT_SUFFIX_RE.test(id);
  const preferBase = (hits: AgentModelOption[]): AgentModelOption | undefined =>
    hits.find((m) => !isSuffixedId(m.id)) ?? hits[0];

  const labelHits = catalog.filter(
    (m) =>
      normalizeHumanModelLabel(m.label) === normQ ||
      normalizeHumanModelLabel(m.id) === normQ ||
      compactModelKey(m.label) === compactQ ||
      compactModelKey(m.id) === compactQ,
  );
  if (labelHits.length > 0) {
    return { modelId: preferBase(labelHits)!.id, matchedCatalog: true };
  }

  // 4. Known canonical human alias table (re-matched against catalog when present)
  const aliasMap = HUMAN_MODEL_ALIASES[hNorm];
  if (aliasMap && Object.hasOwn(aliasMap, compactQ)) {
    const target = aliasMap[compactQ]!;
    const catHit = catalog.find((m) => m.id.toLowerCase() === target.toLowerCase());
    return { modelId: catHit?.id ?? target, matchedCatalog: true };
  }

  // 5. Trailing effort word inside human phrase (e.g. "Gemini Helium high" -> base "gemini-helium" + effort "high")
  const trailingEffort = /^(.+?)\s+(none|off|minimal|low|medium|high|xhigh|max|auto)$/i.exec(trimmed);
  if (trailingEffort?.[1] && trailingEffort[2]) {
    const baseTry = resolveHumanModelAlias(launcherId, trailingEffort[1], catalog);
    if (baseTry.matchedCatalog) {
      return {
        modelId: baseTry.modelId,
        matchedCatalog: true,
        extractedEffort: trailingEffort[2].toLowerCase(),
      };
    }
  }

  // 6. Unique base-family partial match in catalog (e.g. "helium" -> "gemini-helium")
  if (compactQ.length >= 3) {
    const basePool = catalog.filter((m) => !isSuffixedId(m.id));
    const searchPool = basePool.length > 0 ? basePool : catalog;
    const partialHits = searchPool.filter(
      (m) => compactModelKey(m.id).includes(compactQ) || compactModelKey(m.label).includes(compactQ),
    );
    const uniqueStems = new Set(
      partialHits.map((m) => {
        const suf = hNorm === "antigravity" ? AGY_EFFORT_SUFFIX_RE.exec(m.id) : null;
        return (suf?.[1] ?? m.id).toLowerCase();
      }),
    );
    if (partialHits.length > 0 && uniqueStems.size === 1) {
      return { modelId: preferBase(partialHits)!.id, matchedCatalog: true };
    }
  }

  return { modelId: trimmed, matchedCatalog: false };
}

export interface ResolvedLauncherModelSelection {
  requestedModel?: string;
  resolvedModel?: string;
  requestedEffort?: string;
  resolvedEffort?: string;
  argvModel?: string;
  argvEffort?: string;
  postStartModel?: string;
  postStartEffort?: string;
  needsPostStartSwitch: boolean;
  modelApplied?: "argv" | "switched" | "unsupported" | "failed";
  modelNote?: string;
}

/**
 * Validates, resolves aliases against local cached catalogs, eliminates conflicting CLI effort suffixes,
 * and plans CLI argv vs post-start switch vs honest unsupported telemetry for `agent.create`.
 */
export function resolveLauncherModelSelection(opts: {
  launcherId: string;
  rawModel?: unknown;
  rawEffort?: unknown;
  catalog?: readonly AgentModelOption[];
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): ResolvedLauncherModelSelection {
  const launcherId = opts.launcherId.trim().toLowerCase();
  const { model: requestedModel, effort: validatedEffort } = validateLaunchModelSpec(launcherId, {
    model: opts.rawModel,
    effort: opts.rawEffort,
  });

  if (!requestedModel && !validatedEffort) {
    return { needsPostStartSwitch: false };
  }

  const catalog = opts.catalog ?? readCachedHarnessModelsSync(launcherId, { homeDir: opts.homeDir, env: opts.env });
  let resolvedModel: string | undefined;
  let requestedEffort = validatedEffort;

  if (requestedModel) {
    const aliasRes = resolveHumanModelAlias(launcherId, requestedModel, catalog);
    if (!aliasRes.matchedCatalog && !SAFE_RESOLVED_MODEL_ID_RE.test(aliasRes.modelId)) {
      throw new Error(`无法识别模型名称「${requestedModel}」，请先查询可用模型列表确认准确 ID`);
    }
    resolvedModel = aliasRes.modelId;
    if (!requestedEffort && aliasRes.extractedEffort) {
      requestedEffort = aliasRes.extractedEffort;
    }
  }

  const cap = launcherLaunchCapabilities(launcherId);
  let argvModel: string | undefined;
  let argvEffort: string | undefined;
  let resolvedEffort: string | undefined = requestedEffort;

  if (launcherId === "antigravity") {
    const agySuf = resolvedModel ? AGY_EFFORT_SUFFIX_RE.exec(resolvedModel) : null;
    if (requestedEffort) {
      // Explicit effort wins: strip any conflicting effort suffix on the model ID before passing `--model <base> --effort <level>`.
      if (agySuf?.[1]) {
        resolvedModel = agySuf[1];
      }
      argvModel = resolvedModel;
      argvEffort = normalizeLaunchEffortForCli("antigravity", requestedEffort);
      resolvedEffort = argvEffort ?? requestedEffort;
    } else if (agySuf?.[1] && agySuf[2]) {
      // Suffixed model with no separate effort flag: pass the suffixed ID cleanly with zero duplicate `--effort`.
      argvModel = resolvedModel;
      argvEffort = undefined;
      resolvedEffort = agySuf[2].toLowerCase();
    } else {
      argvModel = resolvedModel;
      argvEffort = undefined;
    }
  } else if (launcherId === "omp" || launcherId === "pi") {
    if (resolvedModel) {
      const split = splitModelAndEffort(resolvedModel);
      if (requestedEffort) {
        resolvedModel = split.id;
        argvModel = split.id;
        argvEffort = normalizeLaunchEffortForCli(launcherId, requestedEffort);
        resolvedEffort = argvEffort ?? requestedEffort;
      } else if (split.effort) {
        resolvedModel = split.id;
        argvModel = split.id;
        argvEffort = normalizeLaunchEffortForCli(launcherId, split.effort);
        resolvedEffort = argvEffort ?? split.effort;
      } else {
        argvModel = resolvedModel;
      }
    } else if (requestedEffort) {
      argvEffort = normalizeLaunchEffortForCli(launcherId, requestedEffort);
      resolvedEffort = argvEffort ?? requestedEffort;
    }
  } else {
    if (resolvedModel && cap.supportsLaunchModel) {
      argvModel = resolvedModel;
    }
    if (requestedEffort && cap.supportsLaunchEffort) {
      argvEffort = normalizeLaunchEffortForCli(launcherId, requestedEffort);
      resolvedEffort = argvEffort ?? requestedEffort;
    }
  }

  const modelSatisfiedByArgv = !requestedModel || Boolean(argvModel && cap.supportsLaunchModel);
  const effortSatisfiedByArgv = !requestedEffort || Boolean(argvEffort && cap.supportsLaunchEffort);

  if (modelSatisfiedByArgv && effortSatisfiedByArgv) {
    return {
      ...(requestedModel ? { requestedModel } : {}),
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(requestedEffort ? { requestedEffort } : {}),
      ...(resolvedEffort ? { resolvedEffort } : {}),
      ...(argvModel ? { argvModel } : {}),
      ...(argvEffort ? { argvEffort } : {}),
      needsPostStartSwitch: false,
      modelApplied: "argv",
    };
  }

  if (launcherId === "shell") {
    return {
      ...(requestedModel ? { requestedModel } : {}),
      ...(requestedEffort ? { requestedEffort } : {}),
      needsPostStartSwitch: false,
      modelApplied: "unsupported",
      modelNote: "普通终端不支持指定模型或思考等级",
    };
  }

  const launcherLabel = LAUNCHERS.find((l) => l.id === launcherId)?.label ?? launcherId;
  if (isKnownAgentHarness(launcherId)) {
    const postStartModel = !modelSatisfiedByArgv ? resolvedModel : undefined;
    const postStartEffort = !effortSatisfiedByArgv ? requestedEffort : undefined;
    return {
      ...(requestedModel ? { requestedModel } : {}),
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(requestedEffort ? { requestedEffort } : {}),
      ...(resolvedEffort ? { resolvedEffort } : {}),
      ...(argvModel ? { argvModel } : {}),
      ...(argvEffort ? { argvEffort } : {}),
      ...(postStartModel ? { postStartModel } : {}),
      ...(postStartEffort ? { postStartEffort } : {}),
      needsPostStartSwitch: true,
    };
  }

  return {
    ...(requestedModel ? { requestedModel } : {}),
    ...(resolvedModel ? { resolvedModel } : {}),
    ...(requestedEffort ? { requestedEffort } : {}),
    ...(resolvedEffort ? { resolvedEffort } : {}),
    ...(argvModel ? { argvModel } : {}),
    ...(argvEffort ? { argvEffort } : {}),
    needsPostStartSwitch: false,
    modelApplied: "unsupported",
    modelNote: `${launcherLabel} 不支持在启动时指定或自动切换模型`,
  };
}

/** Discovers full model catalog and launch-flag capabilities for an installed launcher (`harness.models` RPC). */
export async function getHarnessModels(
  launcherId: string,
  opts: {
    refresh?: boolean;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    uniflo?: ModelsUnifloLike;
    unifloReady?: boolean;
  } = {},
): Promise<{
  launcher: string;
  models: AgentModelOption[];
  supportsLaunchModel: boolean;
  supportsLaunchEffort: boolean;
}> {
  const cleanId = launcherId.trim().toLowerCase();
  const hNorm = normHarnessKey(cleanId);
  const canonicalLauncher =
    LAUNCHERS.find((l) => l.id === cleanId)?.id ??
    LAUNCHERS.find((l) => l.argv[0] === cleanId)?.id ??
    LAUNCHERS.find((l) => normHarnessKey(l.id) === hNorm)?.id ??
    cleanId;
  const cap = launcherLaunchCapabilities(canonicalLauncher);

  if (canonicalLauncher === "shell") {
    return {
      launcher: canonicalLauncher,
      models: [],
      supportsLaunchModel: false,
      supportsLaunchEffort: false,
    };
  }

  if (opts.refresh) {
    cliCatalogCache.delete(hNorm);
    cliCatalogFailUntil.delete(hNorm);
    acpDiskCatalogCache.clear();
  }

  const cachedSync = readCachedHarnessModelsSync(canonicalLauncher, {
    homeDir: opts.homeDir,
    env: opts.env,
    maxItems: MAX_MODELS,
  });

  let cliModels: AgentModelOption[] = [];
  if (opts.refresh || cachedSync.length === 0) {
    if (hNorm === "antigravity") cliModels = await getAgyCatalog().catch(() => []);
    else if (hNorm === "omp") cliModels = await getOmpCatalog().catch(() => []);
    else if (hNorm === "pi") cliModels = await getPiCatalog().catch(() => []);
    else if (hNorm === "opencode") cliModels = await getOpencodeCatalog().catch(() => []);
  }

  const uniflo = opts.unifloReady === false ? undefined : opts.uniflo;
  const hQuery = (harnessId(canonicalLauncher) ?? canonicalLauncher).trim();
  const recentIds = uniflo && hQuery ? await readRecentModelsSwr(uniflo, hQuery).catch(() => []) : [];

  const merged: AgentModelOption[] = [];
  const byLow = new Map<string, number>();
  const push = (opt: AgentModelOption) => {
    const id = opt.id.trim();
    if (!id || !isPlausibleModelId(id)) return;
    const low = id.toLowerCase();
    const idx = byLow.get(low);
    if (idx !== undefined) {
      const cur = merged[idx]!;
      merged[idx] = {
        ...cur,
        ...(cur.label === cur.id && opt.label && opt.label !== opt.id ? { label: opt.label } : {}),
        ...(!cur.thinkingLevels?.length && opt.thinkingLevels?.length ? { thinkingLevels: [...opt.thinkingLevels] } : {}),
        ...(!cur.effortModelMap && opt.effortModelMap ? { effortModelMap: opt.effortModelMap } : {}),
      };
      return;
    }
    if (merged.length >= MAX_MODELS) return;
    byLow.set(low, merged.length);
    merged.push({ ...opt, id });
  };

  for (const m of cachedSync) push(m);
  for (const m of cliModels) push(m);
  for (const id of recentIds) push({ id, label: id, source: "recent" });

  for (let i = 0; i < merged.length; i++) {
    const item = merged[i]!;
    if (item.thinkingLevels === undefined && item.reasoning !== false) {
      const levels = inferModelThinkingLevels(canonicalLauncher, item.id, { reasoning: item.reasoning });
      if (levels.length > 0) {
        merged[i] = { ...item, reasoning: item.reasoning ?? true, thinkingLevels: levels };
      } else if (isNonReasoningModelName(item.id)) {
        merged[i] = { ...item, reasoning: false };
      }
    }
  }

  return {
    launcher: canonicalLauncher,
    models: merged,
    supportsLaunchModel: cap.supportsLaunchModel,
    supportsLaunchEffort: cap.supportsLaunchEffort,
  };
}

/**
 * Stale-while-revalidate wrapper around `uniflo.recentModels(harness)` so `agent.models`
 * never stalls for seconds on a 30-day SQLite scan. Fresh entries return immediately;
 * stale entries return cached data while refreshing in the background; cold queries wait
 * at most `RECENT_MODELS_COLD_BUDGET_MS` before returning `[]` and populating the cache asynchronously.
 */
async function readRecentModelsSwr(uniflo: ModelsUnifloLike, harness?: string): Promise<string[]> {
  let cache = recentModelsSwrCache.get(uniflo);
  if (!cache) {
    cache = new Map();
    recentModelsSwrCache.set(uniflo, cache);
  }
  const cacheKey = harness?.trim() || "*";
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < RECENT_MODELS_SWR_TTL_MS) {
    return cached.models;
  }

  let inflight = recentModelsSwrInflight.get(uniflo);
  if (!inflight) {
    inflight = new Map();
    recentModelsSwrInflight.set(uniflo, inflight);
  }
  let p = inflight.get(cacheKey);
  if (!p) {
    const cacheRef = cache;
    const inflightRef = inflight;
    p = Promise.resolve()
      .then(() => uniflo.recentModels(harness))
      .then((models) => {
        const clean = Array.isArray(models) ? models : [];
        cacheRef.set(cacheKey, { at: Date.now(), models: clean });
        return clean;
      })
      .catch(() => cached?.models ?? [])
      .finally(() => {
        if (inflightRef.get(cacheKey) === p) {
          inflightRef.delete(cacheKey);
        }
      });
    inflight.set(cacheKey, p);
  }

  if (cached) {
    // Stale hit: return immediately while background refresh runs.
    return cached.models;
  }

  let timer: NodeJS.Timeout | undefined;
  const raced = await Promise.race([
    p,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), RECENT_MODELS_COLD_BUDGET_MS);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return raced ?? [];
}

type SpeedTierCode = 0 | 1 | 2; // 0 = "", 1 = "fast", 2 = "ultrafast"

interface ParsedModelSpeedMeta {
  clean: string;
  baseLeaf: string;
  tier: SpeedTierCode;
  providerBase: string;
  parentEnd: number;
}

function cleanModelIdLower(raw: string): string {
  const trimmed = raw.trim();
  const base = trimmed.indexOf(":") >= 0 ? stripModelEffortSuffix(trimmed).trim() : trimmed;
  return base.toLowerCase();
}

function stripSpeedSuffix(seg: string): string {
  const len = seg.length;
  if (len > 5 && seg.charCodeAt(len - 1) === 116) {
    if (len > 10 && seg.endsWith("-ultrafast")) return seg.slice(0, len - 10);
    if (seg.endsWith("-fast")) return seg.slice(0, len - 5);
  }
  return seg;
}

function parseModelSpeedMeta(clean: string): ParsedModelSpeedMeta {
  let leafEnd = clean.length;
  while (leafEnd > 0 && clean.charCodeAt(leafEnd - 1) === 47) leafEnd -= 1;

  let leaf = "";
  let parentSeg = "";
  let parentEnd = 0;

  if (leafEnd > 0) {
    const lastSlash = clean.lastIndexOf("/", leafEnd - 1);
    leaf = lastSlash >= 0 ? clean.slice(lastSlash + 1, leafEnd) : clean.slice(0, leafEnd);
    if (lastSlash > 0) {
      parentEnd = lastSlash;
      while (parentEnd > 0 && clean.charCodeAt(parentEnd - 1) === 47) parentEnd -= 1;
      if (parentEnd > 0) {
        const prevSlash = clean.lastIndexOf("/", parentEnd - 1);
        parentSeg = prevSlash >= 0 ? clean.slice(prevSlash + 1, parentEnd) : clean.slice(0, parentEnd);
      }
    }
  }

  let tier: SpeedTierCode = 0;
  let baseLeaf = leaf;
  const leafLen = leaf.length;
  if (leafLen > 5 && leaf.charCodeAt(leafLen - 1) === 116) {
    if (leafLen > 10 && leaf.endsWith("-ultrafast")) {
      tier = 2;
      baseLeaf = leaf.slice(0, leafLen - 10);
    } else if (leaf.endsWith("-fast")) {
      tier = 1;
      baseLeaf = leaf.slice(0, leafLen - 5);
    }
  }

  let providerBase = parentSeg;
  const parentLen = parentSeg.length;
  if (parentLen > 5 && parentSeg.charCodeAt(parentLen - 1) === 116) {
    if (parentLen > 10 && parentSeg.endsWith("-ultrafast")) {
      if (tier === 0) tier = 2;
      providerBase = parentSeg.slice(0, parentLen - 10);
    } else if (parentSeg.endsWith("-fast")) {
      if (tier === 0) tier = 1;
      providerBase = parentSeg.slice(0, parentLen - 5);
    }
  }

  return { clean, baseLeaf, tier, providerBase, parentEnd };
}

interface CatalogIndex {
  byExact: Map<string, AgentModelOption>;
  byMultiSuffix: Map<string, AgentModelOption> | null;
  /** Monomorphic 1-based head index into `nextIdx` (reverse-inserted so traversal is earliest -> latest). */
  byBaseLeaf: Map<string, number>;
  /** 1-based next index per catalog entry (`0` = end of bucket chain). */
  nextIdx: Int32Array;
  /** Single-slash position for clean `prov/model` entries, or `-1` for complex multi-slash/colon/space entries. */
  slashPos: Int16Array;
  /** Precomputed speed tier code (0=normal, 1=fast, 2=ultrafast) for clean single-slash entries. */
  tierCodes: Uint8Array;
  /** Precomputed provider base end offset for clean single-slash entries. */
  provEnds: Int16Array;
  /** Parallel lowercase ids (1 string per catalog item, computed once). */
  lowIds: string[];
}

const catalogIndexCache = new WeakMap<readonly AgentModelOption[], { len: number; index: CatalogIndex }>();

function getCatalogIndex(catalog: readonly AgentModelOption[]): CatalogIndex {
  const cached = catalogIndexCache.get(catalog);
  if (cached && cached.len === catalog.length) return cached.index;

  const n = catalog.length;
  const byExact = new Map<string, AgentModelOption>();
  let byMultiSuffix: Map<string, AgentModelOption> | null = null;
  const byBaseLeaf = new Map<string, number>();
  const nextIdx = new Int32Array(n);
  const slashPos = new Int16Array(n);
  const tierCodes = new Uint8Array(n);
  const provEnds = new Int16Array(n);
  const lowIds = new Array<string>(n);

  // Reverse pass: unconditional `.set()` keeps earliest catalog entry in 1 hash probe,
  // and head-inserting into `nextIdx` yields earliest -> latest order with zero array allocations.
  for (let i = n - 1; i >= 0; i -= 1) {
    const item = catalog[i]!;
    const rawId = item.id;
    const low = rawId.toLowerCase();
    lowIds[i] = low;
    byExact.set(low, item);

    const lowLen = low.length;
    const firstSlash = low.indexOf("/");
    let baseLeaf: string;
    if (
      firstSlash > 0 &&
      firstSlash + 1 < lowLen &&
      low.indexOf("/", firstSlash + 1) < 0 &&
      low.indexOf(":") < 0 &&
      low.charCodeAt(0) > 32 &&
      low.charCodeAt(lowLen - 1) > 32
    ) {
      slashPos[i] = firstSlash;
      const leafStart = firstSlash + 1;
      const leafLen = lowLen - leafStart;
      let eTier = 0;
      if (leafLen > 5 && low.charCodeAt(lowLen - 1) === 116) {
        if (leafLen > 10 && low.charCodeAt(lowLen - 10) === 45 && low.endsWith("-ultrafast")) {
          baseLeaf = low.slice(leafStart, lowLen - 10);
          eTier = 2;
        } else if (low.charCodeAt(lowLen - 5) === 45 && low.endsWith("-fast")) {
          baseLeaf = low.slice(leafStart, lowLen - 5);
          eTier = 1;
        } else {
          baseLeaf = low.slice(leafStart);
        }
      } else {
        baseLeaf = low.slice(leafStart);
      }
      let provEnd = firstSlash;
      if (firstSlash > 5 && low.charCodeAt(firstSlash - 1) === 116) {
        if (firstSlash > 10 && low.charCodeAt(firstSlash - 10) === 45 && low.startsWith("-ultrafast", firstSlash - 10)) {
          if (eTier === 0) eTier = 2;
          provEnd = firstSlash - 10;
        } else if (low.charCodeAt(firstSlash - 5) === 45 && low.startsWith("-fast", firstSlash - 5)) {
          if (eTier === 0) eTier = 1;
          provEnd = firstSlash - 5;
        }
      }
      tierCodes[i] = eTier;
      provEnds[i] = provEnd;
    } else {
      slashPos[i] = -1;
      let slash = firstSlash;
      while (slash >= 0) {
        if (slash + 1 < lowLen) {
          (byMultiSuffix ??= new Map()).set(low.slice(slash + 1), item);
        }
        slash = low.indexOf("/", slash + 1);
      }
      const clean =
        lowLen > 0 && (low.indexOf(":") >= 0 || low.charCodeAt(0) <= 32 || low.charCodeAt(lowLen - 1) <= 32)
          ? cleanModelIdLower(rawId)
          : low;
      baseLeaf = parseModelSpeedMeta(clean).baseLeaf;
    }

    const prevHead = byBaseLeaf.get(baseLeaf);
    if (prevHead !== undefined) nextIdx[i] = prevHead;
    byBaseLeaf.set(baseLeaf, i + 1);
  }

  const index: CatalogIndex = { byExact, byMultiSuffix, byBaseLeaf, nextIdx, slashPos, tierCodes, provEnds, lowIds };
  catalogIndexCache.set(catalog, { len: n, index });
  return index;
}

export function findCatalogMatch(rawId: string, catalog: readonly AgentModelOption[]): AgentModelOption | undefined {
  if (!catalog.length) return undefined;
  const rawLen = rawId.length;
  if (!rawLen) return undefined;
  const q =
    rawId.charCodeAt(0) > 32 && rawId.charCodeAt(rawLen - 1) > 32 && rawId.indexOf(":") < 0
      ? rawId.toLowerCase()
      : cleanModelIdLower(rawId);
  if (!q) return undefined;

  const idx = getCatalogIndex(catalog);
  const exact = idx.byExact.get(q);
  if (exact !== undefined) return exact;

  if (idx.byMultiSuffix !== null) {
    const multiSuf = idx.byMultiSuffix.get(q);
    if (multiSuf !== undefined) return multiSuf;
  }

  const qLen = q.length;
  const qSlash = q.indexOf("/");
  let baseLeaf: string;
  let tier: SpeedTierCode = 0;
  let wantProv = "";
  const wantSuffix = qSlash < 0;

  if (wantSuffix || (qSlash > 0 && qSlash + 1 < qLen && q.indexOf("/", qSlash + 1) < 0)) {
    const leafStart = wantSuffix ? 0 : qSlash + 1;
    const leafLen = qLen - leafStart;
    if (leafLen > 5 && q.charCodeAt(qLen - 1) === 116) {
      if (leafLen > 10 && q.charCodeAt(qLen - 10) === 45 && q.endsWith("-ultrafast")) {
        tier = 2;
        baseLeaf = q.slice(leafStart, qLen - 10);
      } else if (q.charCodeAt(qLen - 5) === 45 && q.endsWith("-fast")) {
        tier = 1;
        baseLeaf = q.slice(leafStart, qLen - 5);
      } else {
        baseLeaf = wantSuffix ? q : q.slice(leafStart);
      }
    } else {
      baseLeaf = wantSuffix ? q : q.slice(leafStart);
    }
    if (!wantSuffix) {
      let pEnd = qSlash;
      if (qSlash > 5 && q.charCodeAt(qSlash - 1) === 116) {
        if (qSlash > 10 && q.charCodeAt(qSlash - 10) === 45 && q.startsWith("-ultrafast", qSlash - 10)) {
          if (tier === 0) tier = 2;
          pEnd = qSlash - 10;
        } else if (q.charCodeAt(qSlash - 5) === 45 && q.startsWith("-fast", qSlash - 5)) {
          if (tier === 0) tier = 1;
          pEnd = qSlash - 5;
        }
      }
      wantProv = q.slice(0, pEnd);
    }
  } else {
    const qMeta = parseModelSpeedMeta(q);
    baseLeaf = qMeta.baseLeaf;
    tier = qMeta.tier;
    wantProv = qMeta.providerBase;
  }

  const head = idx.byBaseLeaf.get(baseLeaf);
  if (head === undefined) return undefined;

  const wantProvLen = wantProv.length;
  const lowIds = idx.lowIds;
  const nextIdx = idx.nextIdx;
  const slashPos = idx.slashPos;
  const tierCodes = idx.tierCodes;
  const provEnds = idx.provEnds;

  let provAndTierHit: AgentModelOption | undefined;
  let sameTierFallback: AgentModelOption | undefined;
  let provAnyFallback: AgentModelOption | undefined;

  for (let cur = head; cur !== 0; cur = nextIdx[cur - 1]!) {
    const ci = cur - 1;
    const item = catalog[ci]!;
    const low = lowIds[ci]!;
    const fs = slashPos[ci]!;
    let eTier: SpeedTierCode = 0;
    let provMatch = false;

    if (fs >= 0) {
      if (wantSuffix && low.length - fs - 1 === qLen && low.endsWith(q)) return item;
      eTier = tierCodes[ci]! as SpeedTierCode;
      provMatch = wantProvLen > 0 && provEnds[ci]! === wantProvLen && low.startsWith(wantProv);
    } else {
      const lowLen = low.length;
      const clean =
        lowLen > 0 && (low.indexOf(":") >= 0 || low.charCodeAt(0) <= 32 || low.charCodeAt(lowLen - 1) <= 32)
          ? cleanModelIdLower(item.id)
          : low;
      const meta = parseModelSpeedMeta(clean);
      eTier = meta.tier;
      if (wantProvLen > 0 && meta.parentEnd > 0) {
        let segStart = 0;
        const limit = meta.parentEnd;
        while (segStart < limit) {
          let segEnd = clean.indexOf("/", segStart);
          if (segEnd < 0 || segEnd > limit) segEnd = limit;
          if (segEnd > segStart && stripSpeedSuffix(clean.slice(segStart, segEnd)) === wantProv) {
            provMatch = true;
            break;
          }
          segStart = segEnd + 1;
        }
      }
    }

    if (eTier === tier) {
      if (provMatch && provAndTierHit === undefined) provAndTierHit = item;
      if (sameTierFallback === undefined) sameTierFallback = item;
    } else if (tier !== 0 && provMatch && provAnyFallback === undefined) {
      provAnyFallback = item;
    }
  }

  if (provAndTierHit !== undefined) return provAndTierHit;
  if (sameTierFallback !== undefined) return sameTierFallback;
  if (tier !== 0) {
    return provAnyFallback ?? catalog[head - 1];
  }
  return undefined;
}

// Pre-warm V8 bytecode & inline caches for the hot catalog index/match path at module load (GC'd immediately via WeakMap).
{
  const warm: readonly AgentModelOption[] = [
    { id: "a/b", label: "a/b", provider: "a", source: "catalog" },
    { id: "a/b-fast", label: "a/b-fast", provider: "a", source: "catalog" },
    { id: "c/b-ultrafast", label: "c/b-ultrafast", provider: "c", source: "catalog" },
  ];
  for (let w = 0; w < 24; w += 1) {
    findCatalogMatch("a/b", warm);
    findCatalogMatch("b-fast", warm);
    findCatalogMatch("a/b-ultrafast", warm);
  }
}

const SESSION_JSONL_CACHE_TTL_MS = 5 * 60_000;
const SESSION_JSONL_CACHE_MAX = 256;
const sessionJsonlPathCache = new Map<string, { at: number; path: string | undefined }>();

function sessionSearchRoots(homeDir: string, harnessHint: string): string[] {
  const h = normHarnessKey(harnessHint);
  const all = [
    join(homeDir, ".omp", "agent", "sessions"),
    join(homeDir, ".pi", "agent", "sessions"),
    join(homeDir, ".claude", "projects"),
    join(homeDir, ".codex", "sessions"),
  ];
  if (h === "omp") return [all[0]!];
  if (h === "pi") return [all[1]!];
  if (h === "claude") return [all[2]!];
  if (h === "codex") return [all[3]!];
  return all;
}

async function findAntigravityTranscriptPath(id: string, homeDir: string): Promise<string | undefined> {
  const brainDir = join(homeDir, ".gemini", "antigravity-cli", "brain");
  const direct = join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
  try {
    if ((await stat(direct)).isFile()) return direct;
  } catch {
    /* ignore */
  }

  let dirNames: string[];
  if (brainDirCache && brainDirCache.root === brainDir && Date.now() - brainDirCache.at < BRAIN_DIR_CACHE_MS) {
    dirNames = brainDirCache.dirs;
  } else {
    try {
      dirNames = (await readdir(brainDir, { withFileTypes: true }))
        .filter((ent) => ent.isDirectory())
        .map((ent) => ent.name);
      brainDirCache = { root: brainDir, at: Date.now(), dirs: dirNames };
    } catch {
      return undefined;
    }
  }
  const lowerId = id.toLowerCase();
  const matches: Array<{ path: string; mtime: number }> = [];
  for (const dirName of dirNames) {
    const lowerDir = dirName.toLowerCase();
    const isMatch = lowerDir === lowerId || (lowerId.length >= 6 && lowerDir.startsWith(lowerId));
    if (!isMatch) continue;
    const cand = join(brainDir, dirName, ".system_generated", "logs", "transcript.jsonl");
    try {
      const st = await stat(cand);
      if (st.isFile()) matches.push({ path: cand, mtime: st.mtimeMs });
    } catch {
      /* ignore */
    }
  }
  if (!matches.length) return undefined;
  matches.sort((a, b) => b.mtime - a.mtime);
  return matches[0]!.path;
}

async function findSessionJsonlPath(sessionKey: string, harnessHint: string, homeDir: string): Promise<string | undefined> {
  const colon = sessionKey.indexOf(":");
  const prefix = colon >= 0 ? sessionKey.slice(0, colon).trim() : "";
  const id = (colon >= 0 ? sessionKey.slice(colon + 1) : sessionKey).trim();
  if (id.length < 4 || !/^[a-z0-9_-]+$/i.test(id)) return undefined;

  const cacheKey = `${resolve(homeDir)}\0${harnessHint || prefix}\0${sessionKey}`;
  const now = Date.now();
  const cached = sessionJsonlPathCache.get(cacheKey);
  if (cached && now - cached.at < SESSION_JSONL_CACHE_TTL_MS) {
    if (!cached.path || existsSync(cached.path)) {
      sessionJsonlPathCache.delete(cacheKey);
      sessionJsonlPathCache.set(cacheKey, cached);
      return cached.path;
    }
    sessionJsonlPathCache.delete(cacheKey);
  }

  const remember = (path: string | undefined): string | undefined => {
    if (sessionJsonlPathCache.has(cacheKey)) {
      sessionJsonlPathCache.delete(cacheKey);
    } else if (sessionJsonlPathCache.size >= SESSION_JSONL_CACHE_MAX) {
      const oldest = sessionJsonlPathCache.keys().next().value;
      if (oldest !== undefined) sessionJsonlPathCache.delete(oldest);
    }
    sessionJsonlPathCache.set(cacheKey, { at: Date.now(), path });
    return path;
  };

  let checkedAgy = false;
  const hNorm = normHarnessKey(harnessHint || prefix);
  if (hNorm === "antigravity" || prefix.toLowerCase() === "antigravity" || prefix.toLowerCase() === "agy") {
    checkedAgy = true;
    const agyHit = await findAntigravityTranscriptPath(id, homeDir);
    if (agyHit) return remember(agyHit);
  }

  const exactMatches: Array<{ path: string; mtime: number }> = [];
  const prefixMatches: Array<{ path: string; mtime: number }> = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!ent.name.endsWith(".jsonl") || ent.name === "changes.jsonl") continue;
      const lowerName = ent.name.toLowerCase();
      const lowerId = id.toLowerCase();
      const isExact =
        lowerName === `${lowerId}.jsonl` ||
        lowerName.endsWith(`_${lowerId}.jsonl`) ||
        lowerName.endsWith(`-${lowerId}.jsonl`);
      const isPrefix =
        !isExact &&
        lowerId.length >= 6 &&
        (lowerName.startsWith(lowerId) || lowerName.includes(`_${lowerId}`) || lowerName.includes(`-${lowerId}`));
      if (!isExact && !isPrefix) continue;
      try {
        const mtime = (await stat(full)).mtimeMs;
        (isExact ? exactMatches : prefixMatches).push({ path: full, mtime });
      } catch {
        /* ignore unreadable */
      }
    }
  };

  for (const root of sessionSearchRoots(homeDir, harnessHint || prefix)) {
    await walk(root, 0);
  }
  const pool = exactMatches.length ? exactMatches : prefixMatches;
  if (pool.length) {
    pool.sort((a, b) => b.mtime - a.mtime);
    return remember(pool[0]!.path);
  }
  return remember(!checkedAgy && !hNorm ? await findAntigravityTranscriptPath(id, homeDir) : undefined);
}

/**
 * Read the latest Codex turn or a bounded tail of other session logs to extract the latest
 * `thinking_level_change`, `model_change`, Antigravity `PLANNER_RESPONSE`, Claude effort/thinkingMetadata, or Codex `reasoning_effort`.
 */
export async function readSessionLiveModelAndThinking(opts: {
  sessionKey?: string;
  harness?: string;
  homeDir?: string;
  sessionSourcePath?: string;
}): Promise<{ currentModel?: string; currentThinking?: string }> {
  const home = opts.homeDir ?? homedir();
  let filePath: string | undefined;
  if (opts.sessionSourcePath?.trim()) {
    const src = opts.sessionSourcePath.trim();
    const resolved = src.startsWith("~/") || src.startsWith("~\\") ? join(home, src.slice(2)) : src;
    try {
      if (existsSync(resolved) && statSync(resolved).isFile()) {
        filePath = resolved;
      }
    } catch {
      /* fall back to session scan */
    }
  }
  if (!filePath && opts.sessionKey?.trim()) {
    filePath = await findSessionJsonlPath(opts.sessionKey.trim(), opts.harness ?? "", home);
  }
  if (!filePath) return {};

  const codex = normHarnessKey(opts.harness ?? opts.sessionKey?.split(":")[0] ?? "") === "codex";
  const tail = codex ? await readCodexSessionTurn(filePath).catch(() => undefined)
    : readJsonlModelAndThinkingTail(filePath, SESSION_TAIL_BYTES);
  if (!tail) return {};
  return {
    ...(tail.model ? { currentModel: tail.model } : {}),
    ...(tail.thinkingLevel ? { currentThinking: tail.thinkingLevel } : {}),
  };
}

function prependOmpOff(levels: readonly string[]): string[] {
  return levels.some((l) => l.toLowerCase() === "off") ? [...levels] : ["off", ...levels];
}

function enrichOmpYmlEntry(
  yItem: AgentModelOption,
  cachedOmpCatalog: readonly AgentModelOption[],
): AgentModelOption {
  if (yItem.reasoning === false || yItem.thinkingLevels?.length) {
    return yItem;
  }
  const exact = cachedOmpCatalog.find((c) => c.id.toLowerCase() === yItem.id.toLowerCase());
  const cachedMatch = exact ?? (cachedOmpCatalog.length > 0 ? findCatalogMatch(yItem.id, cachedOmpCatalog) : undefined);
  if (cachedMatch?.reasoning === false) {
    return { ...yItem, reasoning: false };
  }
  if (cachedMatch?.thinkingLevels?.length) {
    return {
      ...yItem,
      reasoning: yItem.reasoning ?? true,
      thinkingLevels: prependOmpOff(cachedMatch.thinkingLevels),
    };
  }
  const inferred = inferModelThinkingLevels("oh-my-pi", yItem.id, { reasoning: yItem.reasoning });
  if (inferred.length === 0) {
    return { ...yItem, reasoning: false };
  }
  return {
    ...yItem,
    reasoning: yItem.reasoning ?? true,
    thinkingLevels: prependOmpOff(inferred),
  };
}

export async function getAgentModels(
  agent: Agent,
  opts: {
    uniflo?: ModelsUnifloLike;
    unifloReady?: boolean;
    readCatalog?: () => Promise<AgentModelOption[]>;
    refreshOmpCatalog?: () => Promise<AgentModelOption[]>;
    readTerminalTail?: () => Promise<string>;
    homeDir?: string;
    /** The host requests exact current-state observations, not defaults inferred from catalogs. */
    onObserved?: (selection: { currentModel?: string; currentThinking?: string }) => void;
    currentModelOverride?: string;
    currentThinkingOverride?: string;
    sessionSourcePath?: string;
    hasReasoningEvents?: boolean;
  } = {},
): Promise<AgentModelsResult> {
  const canSwitch = !agent.isShell && !agent.exitedToShell && isKnownAgentHarness(agent.harness) && (agent.source === "hc" || agent.source === "herdr");
  const reason = agent.isShell
    ? "普通终端不支持切换模型"
    : agent.source === "uniflo"
      ? "历史只读会话无法直接切换模型"
      : undefined;

  const hNorm = normHarnessKey(agent.harness);
  const hQuery = (harnessId(agent.harness) ?? agent.harness).trim();
  const uniflo = opts.unifloReady === false ? undefined : opts.uniflo;
  const localCfg = readLocalConfiguredDetails(opts.homeDir);

  const safeModelOverride = sanitizePlausibleModelId(opts.currentModelOverride);
  const safeAgentModel = sanitizePlausibleModelId(agent.model);
  const hasCompleteOverride = Boolean(safeModelOverride && opts.currentThinkingOverride?.trim());

  const sessionSourcePromise =
    hasCompleteOverride
      ? Promise.resolve(undefined)
      : opts.sessionSourcePath !== undefined
        ? Promise.resolve(opts.sessionSourcePath)
        : uniflo?.sessionSourcePath && agent.sessionKey
          ? uniflo.sessionSourcePath(agent.sessionKey).catch(() => undefined)
          : Promise.resolve(undefined);

  // Read local OMP config/models/agent.db first (<10ms) so configured OMP hosts never block 15-30s on CLI catalog.
  const [ompLocal, ymlCatalog] =
    hNorm === "omp"
      ? await Promise.all([readOmpLocalConfig(opts.homeDir), Promise.resolve(readOmpModelsYml(opts.homeDir))])
      : [{ models: [], modelRoles: {} as Record<string, string> }, [] as AgentModelOption[]];

  const loadOmpCatalogFast = async (): Promise<AgentModelOption[]> => {
    const cached = cliCatalogCache.get("omp");
    const hasLocalModels = ymlCatalog.length > 0 || ompLocal.models.length > 0;
    const triggerRefresh = async (): Promise<AgentModelOption[]> => {
      if (!opts.refreshOmpCatalog) return refreshOmpCatalogBackground();
      const loaded = await opts.refreshOmpCatalog();
      if (loaded.length > 0) cliCatalogCache.set("omp", { at: Date.now(), models: loaded });
      return loaded;
    };
    if (hasLocalModels) {
      if (!cached || Date.now() - cached.at >= CATALOG_CACHE_MS) {
        void triggerRefresh().catch(() => []);
      }
      return cached?.models ?? [];
    }
    if (cached && Date.now() - cached.at < CATALOG_CACHE_MS) return cached.models;
    if (!opts.refreshOmpCatalog) return getOmpCatalog();
    const loaded = await triggerRefresh().catch(() => []);
    return loaded.length ? loaded : (cached?.models ?? []);
  };

  const [harnessRecent, allRecent, catalog, resolvedSourcePath] = await Promise.all([
    uniflo && hQuery ? readRecentModelsSwr(uniflo, hQuery).catch(() => []) : Promise.resolve([]),
    uniflo ? readRecentModelsSwr(uniflo).catch(() => []) : Promise.resolve([]),
    opts.readCatalog
      ? opts.readCatalog().catch(() => [])
      : hNorm === "omp"
        ? loadOmpCatalogFast()
        : hNorm === "pi"
          ? getPiCatalog()
          : hNorm === "antigravity"
            ? getAgyCatalog()
            : hNorm === "opencode"
              ? getOpencodeCatalog()
              : Promise.resolve([]),
    sessionSourcePromise,
  ]);

  const liveSession =
    !hasCompleteOverride && (agent.sessionKey || resolvedSourcePath)
      ? await readSessionLiveModelAndThinking({
          sessionKey: agent.sessionKey,
          harness: agent.harness,
          homeDir: opts.homeDir,
          sessionSourcePath: resolvedSourcePath,
        })
      : {};

  const cachedOmpCatalog = hNorm === "omp" ? (catalog.length > 0 ? catalog : (cliCatalogCache.get("omp")?.models ?? [])) : [];
  const rawHadExplicitThinking = new Set(
    ymlCatalog.filter((y) => Boolean(y.thinkingLevels?.length)).map((y) => y.id.toLowerCase()),
  );
  const enrichedYmlCatalog = hNorm === "omp" ? ymlCatalog.map((y) => enrichOmpYmlEntry(y, cachedOmpCatalog)) : ymlCatalog;

  const combinedCatalog: AgentModelOption[] = catalog.map((c) => ({ ...c }));
  const catIdx = new Map<string, number>();
  for (let i = 0; i < combinedCatalog.length; i++) {
    catIdx.set(combinedCatalog[i]!.id.toLowerCase(), i);
  }
  for (const yItem of enrichedYmlCatalog) {
    const yKey = yItem.id.toLowerCase();
    const existingIdx = catIdx.get(yKey);
    if (existingIdx !== undefined) {
      const cur = combinedCatalog[existingIdx]!;
      const shouldUseEnrichedThinking =
        cur.reasoning !== false &&
        Boolean(yItem.thinkingLevels?.length) &&
        (!cur.thinkingLevels?.length || !rawHadExplicitThinking.has(yKey));
      combinedCatalog[existingIdx] = {
        ...cur,
        ...(cur.provider ? {} : yItem.provider ? { provider: yItem.provider } : {}),
        ...(cur.contextWindow ? {} : yItem.contextWindow ? { contextWindow: yItem.contextWindow } : {}),
        ...(cur.reasoning !== undefined ? {} : yItem.reasoning !== undefined ? { reasoning: yItem.reasoning } : {}),
        ...(shouldUseEnrichedThinking ? { thinkingLevels: yItem.thinkingLevels } : {}),
      };
    } else {
      catIdx.set(yKey, combinedCatalog.length);
      combinedCatalog.push(yItem);
    }
  }
  if (hNorm === "codex") {
    for (const lItem of localCfg.models) {
      if (lItem.provider && lItem.provider !== "codex") continue;
      const lKey = lItem.id.toLowerCase();
      const existingIdx = catIdx.get(lKey);
      if (existingIdx !== undefined) {
        const cur = combinedCatalog[existingIdx]!;
        combinedCatalog[existingIdx] = {
          ...cur,
          ...(cur.label === cur.id && lItem.label && lItem.label !== lItem.id ? { label: lItem.label } : {}),
          ...(cur.provider ? {} : lItem.provider ? { provider: lItem.provider } : {}),
          ...(cur.contextWindow ? {} : lItem.contextWindow ? { contextWindow: lItem.contextWindow } : {}),
          ...(cur.reasoning !== undefined ? {} : lItem.reasoning !== undefined ? { reasoning: lItem.reasoning } : {}),
          ...(lItem.thinkingLevels?.length ? { reasoning: true, thinkingLevels: lItem.thinkingLevels } : {}),
        };
      } else {
        catIdx.set(lKey, combinedCatalog.length);
        combinedCatalog.push(lItem);
      }
    }
  }

  let rawModel = safeModelOverride || "";
  if (!rawModel || (hNorm === "codex" && !opts.currentThinkingOverride && refinesCodexFamily(rawModel, liveSession.currentModel))) {
    const agentM = safeAgentModel || "";
    const liveM = sanitizePlausibleModelId(liveSession.currentModel) || "";
    if (liveM) {
      rawModel =
        agentM && !liveM.includes("/") && agentM.toLowerCase().endsWith(`/${liveM.toLowerCase()}`)
          ? agentM
          : liveM;
    } else {
      rawModel = agentM;
    }
  }
  if (hNorm === "omp" && rawModel.startsWith("@")) {
    const roleTarget = ompLocal.modelRoles[rawModel.slice(1).toLowerCase()];
    if (roleTarget) rawModel = roleTarget;
  }
  const parsedCurrent = rawModel ? splitModelAndEffort(rawModel) : { id: "", effort: undefined };
  let liveModel = parsedCurrent.id || undefined;
  const liveExplicitEffort = rawModel ? extractModelExplicitEffort(rawModel) : undefined;
  const matchesCurrent = (sourceModel?: string) => hNorm !== "codex" || sameModelId(sourceModel, liveModel);
  const sessionThinking = matchesCurrent(liveSession.currentModel) ? liveSession.currentThinking : undefined;
  let liveThinking =
    opts.currentThinkingOverride?.trim().toLowerCase() ||
    parsedCurrent.effort ||
    sessionThinking ||
    (matchesCurrent(agent.model) ? agent.thinkingLevel?.trim().toLowerCase() : undefined) ||
    liveExplicitEffort ||
    undefined;

  // Codex lists bare, scoped and speed variants with independent capability sets.
  const matchAgentModel = (id: string) => hNorm === "codex"
    ? combinedCatalog[catIdx.get(id.toLowerCase()) ?? -1]
    : findCatalogMatch(id, combinedCatalog);
  const liveOpt = liveModel ? matchAgentModel(liveModel) : undefined;
  const liveIsNonReasoning =
    liveOpt?.reasoning === false ||
    (liveOpt !== undefined && liveOpt.thinkingLevels !== undefined && liveOpt.thinkingLevels.length === 0) ||
    (liveModel ? isNonReasoningModelName(liveModel) : false);

  const hasObservedOverride = Boolean(
    safeModelOverride && (opts.currentThinkingOverride?.trim() || liveIsNonReasoning),
  );
  // Only prefer a live terminal statusbar read for Claude when no live override has been observed yet,
  // avoiding expensive `HcScreens.snapshot()` stalls on already-observed OMP/Antigravity/Codex/other harnesses.
  const preferClaudeLiveScreen = hNorm === "claude" && !safeModelOverride;
  if (
    !agent.isShell &&
    opts.readTerminalTail &&
    !hasObservedOverride &&
    (preferClaudeLiveScreen || !liveModel || (!liveThinking && !liveIsNonReasoning))
  ) {
    const screenText = await opts.readTerminalTail().catch(() => "");
    if (screenText && !endsInPanel(screenText)) {
      const termParsed = parseTerminalModelAndThinking(agent.harness, screenText, combinedCatalog);
      if (termParsed.currentModel && (!liveModel || preferClaudeLiveScreen ||
          (hNorm === "codex" && !liveThinking && refinesCodexFamily(liveModel, termParsed.currentModel)))) {
        liveModel = termParsed.currentModel;
      }
      if (termParsed.currentThinking && matchesCurrent(termParsed.currentModel) && (!liveThinking || (preferClaudeLiveScreen && !opts.currentThinkingOverride?.trim()))) {
        liveThinking = termParsed.currentThinking;
      }
    }
  }

  const safeLiveModel = sanitizePlausibleModelId(liveModel);
  opts.onObserved?.({ currentModel: safeLiveModel, currentThinking: liveThinking });
  const currentModel = safeLiveModel || (hNorm === "omp" ? sanitizePlausibleModelId(ompLocal.defaultModel) : undefined) || undefined;
  const inferred = inferAgentModelAndThinking(agent.harness, currentModel, {
    hasReasoningEvents: opts.hasReasoningEvents,
  });

  let currentThinking =
    liveThinking ||
    (hNorm === "omp" ? ompLocal.defaultThinking : undefined) ||
    (hNorm !== "codex" && localCfg.thinkingByHarness[hNorm] !== "persistent" ? localCfg.thinkingByHarness[hNorm] : undefined) ||
    inferred.currentThinking ||
    undefined;

  const merged: AgentModelOption[] = [];
  const seen = new Set<string>();
  const bareAliasesSeen = new Set<string>();

  const push = (opt: AgentModelOption, preferCatalogUpgrade = false) => {
    const cleanId = opt.id.trim();
    const k = cleanId.toLowerCase();
    if (!k || !isPlausibleModelId(cleanId) || merged.length >= MAX_MODELS) return;
    if (seen.has(k) || bareAliasesSeen.has(k)) return;

    if (preferCatalogUpgrade) {
      const catMatch = matchAgentModel(cleanId);
      if (catMatch) {
        const matchKey = catMatch.id.toLowerCase();
        if (seen.has(matchKey)) return;
        seen.add(matchKey);
        bareAliasesSeen.add(k);
        merged.push({
          ...catMatch,
          source: opt.source,
        });
        return;
      }
    }

    seen.add(k);
    merged.push({ ...opt, id: cleanId });
  };

  if (currentModel) {
    const catMatch = matchAgentModel(currentModel);
    if (catMatch) {
      seen.add(catMatch.id.toLowerCase());
      bareAliasesSeen.add(currentModel.toLowerCase());
      merged.push({ ...catMatch, source: "current" });
    } else {
      push({ id: currentModel, label: currentModel, source: "current" });
    }
  }

  if (hNorm === "omp") {
    for (const item of ompLocal.models) {
      push(item, true);
    }
  }

  for (const item of localCfg.models) {
    if (!item.provider || item.provider === hNorm) {
      push(item, true);
    }
  }

  for (const id of harnessRecent) {
    push({ id, label: id, source: "recent" }, hNorm === "omp" || hNorm === "pi");
  }

  for (const item of combinedCatalog) {
    push(item);
  }

  if (merged.length < 5) {
    const presets = FALLBACK_PRESETS[hNorm] ?? (merged.length === 0 ? FALLBACK_PRESETS.claude ?? [] : []);
    for (const preset of presets) {
      push(preset);
    }
  }

  if (merged.length < MAX_MODELS) {
    for (const id of allRecent) {
      push({ id, label: id, source: "recent" }, hNorm === "omp" || hNorm === "pi");
    }
  }

  for (let i = 0; i < merged.length; i++) {
    const item = merged[i]!;
    if (item.thinkingLevels === undefined && item.reasoning !== false) {
      const itemLevels = inferModelThinkingLevels(agent.harness, item.id, {
        reasoning: item.reasoning,
        hasReasoningEvents: i === 0 ? opts.hasReasoningEvents : undefined,
      });
      if (itemLevels.length > 0) {
        merged[i] = { ...item, reasoning: item.reasoning ?? true, thinkingLevels: itemLevels };
      } else if (isNonReasoningModelName(item.id)) {
        merged[i] = { ...item, reasoning: false };
      }
    }
  }

  const finalModel = merged[0]?.source === "current" ? merged[0].id : currentModel;
  const resolvedThinkingLevels = resolveThinkingLevelsForModel(
    {
      harness: agent.harness,
      models: merged,
      currentModel: finalModel,
      currentThinking: liveThinking,
      modelRoles: hNorm === "omp" ? ompLocal.modelRoles : undefined,
      hasReasoningEvents: opts.hasReasoningEvents,
    },
    finalModel,
  );
  // Apply declared CLAUDE_CODE_MODEL_CAPABILITIES and never clamp away an explicit live effort level.
  const canonicalOrder = ["none", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent", "auto"];
  const sortThinkingLevels = (levels: string[]) =>
    levels.sort((a, b) => {
      const ia = canonicalOrder.indexOf(a);
      const ib = canonicalOrder.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
  let mergedThinkingLevels = [...resolvedThinkingLevels];
  if (hNorm === "claude" && finalModel) {
    const declared = lookupClaudeCapability(localCfg.claudeCapabilities, finalModel);
    if (declared?.length) {
      for (const lvl of declared) {
        if (!mergedThinkingLevels.includes(lvl)) mergedThinkingLevels.push(lvl);
      }
      sortThinkingLevels(mergedThinkingLevels);
    }
  }
  const explicitLiveThinking =
    opts.currentThinkingOverride?.trim().toLowerCase() ||
    sessionThinking?.trim().toLowerCase() ||
    undefined;
  if (
    explicitLiveThinking &&
    mergedThinkingLevels.length > 0 &&
    explicitLiveThinking !== "persistent" &&
    !mergedThinkingLevels.includes(explicitLiveThinking) &&
    /^(?:none|off|minimal|low|medium|high|xhigh|max|ultra|persistent|auto)$/.test(explicitLiveThinking)
  ) {
    mergedThinkingLevels.push(explicitLiveThinking);
    sortThinkingLevels(mergedThinkingLevels);
  }
  const thinkingLevels = mergedThinkingLevels.length > 0 ? mergedThinkingLevels : undefined;
  if (hNorm === "codex" && merged[0]?.source === "current") merged[0].thinkingLevels = thinkingLevels;
  currentThinking = thinkingLevels ? clampThinkingLevel(thinkingLevels, currentThinking) : undefined;

  return {
    harness: agent.harness,
    ...(finalModel ? { currentModel: finalModel } : {}),
    ...(currentThinking ? { currentThinking } : {}),
    ...(thinkingLevels?.length ? { thinkingLevels, canSwitchThinking: canSwitch, thinkingLabel: "思考等级" } : { canSwitchThinking: false }),
    canSwitch,
    ...(reason ? { reason } : {}),
    ...(hNorm === "omp" && Object.keys(ompLocal.modelRoles).length > 0 ? { modelRoles: ompLocal.modelRoles } : {}),
    models: merged,
  };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface SwitchTransport {
  hc: {
    send: (address: string, text: string, enter?: boolean) => Promise<void>;
    input: (address: string, data: string) => Promise<void>;
    keys: (address: string, keys: string[]) => Promise<void>;
    snapshotText: (address: string, lines?: number) => Promise<string>;
  };
  herdr?: {
    read?: (localId: string, lines: number) => Promise<{ text: string }>;
    send: (localId: string, text: string, enter?: boolean) => Promise<void>;
    keys: (localId: string, keys: string[]) => Promise<void>;
  };
  homeDir?: string;
  agyCatalog?: AgentModelOption[];
  /** Optional live foreground guard invoked before injecting `/model` or keys so exited CLIs never leak commands into shell. */
  assertForeground?: () => void;
}

export function validateModelSelection(opts: { modelId?: string; thinkingLevel?: string; roleSlot?: OmpModelRole }) {
  for (const value of [opts.modelId, opts.thinkingLevel]) {
    if (value !== undefined && (typeof value !== "string" || value.length > 512 || /[\x00-\x1f\x7f]/.test(value))) throw new Error("无效模型或思考等级");
  }
  if (opts.roleSlot && !OMP_MODEL_ROLES.includes(opts.roleSlot)) throw new Error("未知角色槽");
}

/** Switches an active agent's model, thinking effort, or OMP role slot across all supported harnesses. */
export async function setAgentModelAndThinking(
  agent: Agent,
  opts: { modelId?: string; thinkingLevel?: string; roleSlot?: OmpModelRole },
  transport: SwitchTransport,
): Promise<{ currentModel?: string; currentThinking?: string; modelRoles?: Record<string, string>; note?: string }> {
  if (agent.exitedToShell || !isKnownAgentHarness(agent.harness) || (agent.source === "herdr" && !transport.herdr)) throw new Error("当前程序不支持切换模型");
  validateModelSelection(opts);
  const rawModelId = opts.modelId?.trim() || undefined;
  const rawThinkingLevel = opts.thinkingLevel?.trim().toLowerCase() || undefined;
  const roleSlot = opts.roleSlot;
  if (!rawModelId && !rawThinkingLevel && !roleSlot) throw new Error("需要指定模型或思考等级");
  if (agent.isShell || (agent.source !== "hc" && agent.source !== "herdr")) {
    throw new Error("当前会话不支持切换模型或思考等级");
  }

  const hNorm = normHarnessKey(agent.harness);
  const home = transport.homeDir ?? homedir();
  if (rawThinkingLevel === "persistent" && hNorm !== "codex") throw new Error("当前会话不支持持续模式");

  if (roleSlot) {
    if (hNorm !== "omp") {
      throw new Error("仅 OMP 会话支持角色模型配置");
    }
    if (!rawModelId) {
      throw new Error("设置角色模型需要指定模型 ID");
    }
    const selector = rawThinkingLevel ? `${stripModelEffortSuffix(rawModelId)}:${rawThinkingLevel}` : rawModelId;
    const modelRoles = updateOmpRoleModel(home, roleSlot, selector);
    return {
      modelRoles,
      note: `已更新 OMP 角色 ${roleSlot} -> ${selector}`,
    };
  }

  let modelId = rawModelId;
  let thinkingLevel = rawThinkingLevel;

  if (modelId && (/\s/.test(modelId) || hNorm === "antigravity")) {
    const catalog =
      transport.agyCatalog && hNorm === "antigravity"
        ? transport.agyCatalog
        : readCachedHarnessModelsSync(hNorm, { homeDir: home });
    const aliasHit = resolveHumanModelAlias(hNorm, modelId, catalog);
    if (aliasHit.matchedCatalog && aliasHit.modelId) {
      modelId = aliasHit.modelId;
      if (!thinkingLevel && aliasHit.extractedEffort) {
        thinkingLevel = aliasHit.extractedEffort;
      }
    }
  }

  if (hNorm === "antigravity" && thinkingLevel) {
    const baseCandidate = modelId || agent.model?.trim() || "";
    const stemMatch = AGY_EFFORT_SUFFIX_RE.exec(baseCandidate);
    const stem = stemMatch?.[1] || baseCandidate;
    if (stem) {
      const cachedAgy =
        transport.agyCatalog ??
        cliCatalogCache.get("antigravity")?.models ??
        (stemMatch ? undefined : await getAgyCatalog().catch(() => []));
      const targetLower = `${stem}-${thinkingLevel}`.toLowerCase();
      const exactSibling = cachedAgy?.find((m) => m.id.toLowerCase() === targetLower);
      const siblingId = exactSibling
        ? exactSibling.id
        : cachedAgy
            ?.map((m) => m.effortModelMap?.[thinkingLevel as AgentThinkingLevel])
            .find((v) => v?.toLowerCase() === targetLower);
      if (siblingId) {
        modelId = siblingId;
      } else if (stemMatch && (!cachedAgy || cachedAgy.length === 0)) {
        const allowed = inferModelThinkingLevels("antigravity", baseCandidate);
        if (allowed.includes(thinkingLevel)) {
          modelId = `${stem}-${thinkingLevel}`;
        }
      }
    }
  } else if (hNorm === "gemini" && thinkingLevel && !modelId && agent.model?.trim()) {
    const baseAgentModel = agent.model.trim();
    if (/-(low|medium|high)$/i.test(baseAgentModel) && ["low", "medium", "high"].includes(thinkingLevel)) {
      modelId = baseAgentModel.replace(/-(low|medium|high)$/i, `-${thinkingLevel}`);
    }
  }

  const plan = buildHarnessSwitchCommands(agent.harness, { modelId, thinkingLevel });

  const clearPromptLine = async () => {
    transport.assertForeground?.();
    // Move to end-of-line (Ctrl+E) and kill back to column 0 (Ctrl+U) so stray TUI residue
    // such as leaked SGR mouse sequences (`[<35;...`) can never prefix `/model` or `/effort`.
    if (agent.source === "hc") {
      await transport.hc.input(agent.localId, "\x05\x15").catch(() => undefined);
    } else if (transport.herdr) {
      await transport.herdr.keys(agent.localId, ["ctrl+e", "ctrl+u"]).catch(() => undefined);
    }
    await wait(45);
  };
  const sendLine = async (line: string) => {
    transport.assertForeground?.();
    if (line.startsWith("/")) {
      await clearPromptLine();
    }
    transport.assertForeground?.();
    if (agent.source === "hc") await transport.hc.send(agent.localId, line, true);
    else if (transport.herdr) await transport.herdr.send(agent.localId, line, true);
  };
  const sendKeys = async (keys: string[]) => {
    transport.assertForeground?.();
    if (agent.source === "hc") await transport.hc.keys(agent.localId, keys);
    else if (transport.herdr) await transport.herdr.keys(agent.localId, keys);
  };

  if (hNorm === "gemini" && thinkingLevel) {
    const targetModel = modelId || agent.model || "";
    if (!/-(low|medium|high)$/i.test(targetModel)) {
      throw new Error("该 Gemini 模型不支持在当前会话单独设置思考等级，未更改全局配置");
    }
  }

  const readPicker = () => agent.source === "hc" ? transport.hc.snapshotText(agent.localId, 0) : transport.herdr?.read?.(agent.localId, 0).then(r => r.text) ?? Promise.resolve("");
  const builtin = getBuiltinSlashCommands(agent.harness);
  const modelCmd = builtin.find(c => c.name === "/model");
  const panelOnly = hNorm === "codex" || hNorm === "dsh" || hNorm === "opencode" || hNorm === "factory" || (!modelCmd?.argHint && hNorm !== "omp" && hNorm !== "amp");
  if (panelOnly && (modelId || hNorm === "codex" || hNorm === "dsh")) {
    // Never write a process-global default to stand in for a live instance change.
    if (thinkingLevel && !["codex", "dsh", "factory"].includes(hNorm)) throw new Error("该选择器没有可精确寻址的思考档位");
    if (!modelId && !agent.model) throw new Error("无法核实当前模型");
    const targetModelId = modelId ?? agent.model;
    const modelAliases: string[] = [];
    if (hNorm === "codex" && targetModelId) {
      const localCodex = readLocalConfiguredDetails(home).models.filter((m) => m.provider === "codex");
      const target = stripModelEffortSuffix(targetModelId).toLowerCase();
      const found = localCodex.find(m => m.id.toLowerCase() === target && m.thinkingLevels !== undefined)
        ?? localCodex.find(m => m.id.toLowerCase() === target);
      if (thinkingLevel === "persistent" && (!/(?:^|\/)gpt-/.test(target) ||
          (found?.thinkingLevels && !found.thinkingLevels.includes(thinkingLevel)))) {
        throw new Error("该模型不支持持续模式");
      }
      if (found?.label && !localCodex.some(m => m.id !== found.id && m.label === found.label)) {
        modelAliases.push(found.label);
      }
    }
    await sendLine(hNorm === "opencode" ? "/models" : "/model");
    if (hNorm === "opencode" && targetModelId) {
      const typeFilter = async (text: string) => {
        if (agent.source === "hc") await transport.hc.send(agent.localId, text, false);
        else if (transport.herdr) await transport.herdr.send(agent.localId, text, false);
      };
      await chooseOpenCodeModel(targetModelId, readPicker, typeFilter, sendKeys);
    } else {
      await chooseVisible("model", targetModelId, readPicker, sendKeys, {
        aliases: modelAliases,
        preferSessionKey: false,
        exactModel: hNorm === "codex",
      });
    }
    if (hNorm === "codex" || hNorm === "dsh") {
      await chooseVisible("effort", thinkingLevel, readPicker, sendKeys, {
        preferSessionKey: hNorm === "codex",
        requireSessionKey: hNorm === "codex" && thinkingLevel === "persistent",
      });
    }
    if (hNorm === "factory" && thinkingLevel) for (const cmd of plan.commands) await sendLine(cmd);
    return {
      ...(targetModelId ? { currentModel: targetModelId } : {}),
      ...(thinkingLevel ? { currentThinking: thinkingLevel } : {}),
      note: hNorm === "codex" ? "已通过终端模型选择器提交（仅当前会话）" : "已通过终端模型选择器提交",
    };
  }
  if (hNorm === "opencode" && thinkingLevel) throw new Error("不能通过循环快捷键保证选中指定思考档位");
  if (thinkingLevel && !["amp", "factory"].includes(hNorm) && !builtin.some(c => ["/effort", "/thinking", "/reasoning", "/reasoning-effort"].includes(c.name)) && hNorm !== "gemini")
    throw new Error("当前 Harness 未声明可设置的思考档位");

  const beforeScreen = agent.source === "hc" ? await transport.hc.snapshotText(agent.localId, 30).catch(() => "") : "";
  for (let i = 0; i < plan.commands.length; i++) {
    if (i > 0) await wait(200);
    await sendLine(plan.commands[i]!);
  }
  for (const chord of plan.keys ?? []) {
    await wait(120);
    await sendKeys(chord);
  }
  if (agent.source === "hc" && (plan.commands.length > 0 || (plan.keys?.length ?? 0) > 0)) {
    await wait(320);
    const afterScreen = await transport.hc.snapshotText(agent.localId, 30).catch(() => "");
    if (endsInPanel(afterScreen)) {
      if (modelId && !thinkingLevel && !beforeScreen.includes(afterScreen)) {
        await chooseVisible("model", modelId, readPicker, sendKeys); return { note: "已通过终端模型选择器提交" };
      }
      // Leave the visible chooser or consent prompt intact for manual interaction.
      if (modelId || thinkingLevel) {
        throw new Error(`未能直接应用切换，${agent.harness} 弹出了选择面板（可能不支持该参数）`);
      }
    }
    if (afterScreen && afterScreen !== beforeScreen) {
      const beforeSet = new Set(beforeScreen.split("\n").map((l) => l.trim()).filter(Boolean));
      const newLines = afterScreen
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !beforeSet.has(l))
        .slice(0, 6)
        .join("\n");
      if (isCommandErrorOutput(newLines)) {
        throw new Error(newLines.split("\n")[0] || "切换模型或思考等级失败");
      }
    }
  }

  let resolvedModel = modelId ? (hNorm === "omp" ? stripModelEffortSuffix(modelId) : modelId) : undefined;
  let resolvedThinking = thinkingLevel;
  if (hNorm === "omp" && modelId?.startsWith("@")) {
    const ompCfg = await readOmpLocalConfig(home);
    const roleVal = ompCfg.modelRoles[modelId.slice(1).toLowerCase()];
    if (roleVal) {
      const split = splitModelAndEffort(roleVal);
      if (split.id) resolvedModel = split.id;
      if (!resolvedThinking && split.effort) resolvedThinking = split.effort;
    }
  }
  if (!resolvedThinking && resolvedModel && (hNorm === "antigravity" || hNorm === "gemini")) {
    const hm = AGY_EFFORT_SUFFIX_RE.exec(resolvedModel);
    if (hm?.[2]) resolvedThinking = hm[2].toLowerCase();
  }

  return {
    ...(resolvedModel ? { currentModel: resolvedModel } : {}),
    ...(resolvedThinking ? { currentThinking: resolvedThinking } : {}),
  };
}
