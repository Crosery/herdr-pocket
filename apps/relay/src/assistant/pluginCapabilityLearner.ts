/**
 * Assistant Proactive Plugin Model Capability Profiling & Usage-Driven Learning Engine.
 *
 * 1. Proactive profiling (`profilePluginCatalog`): triggered on plugin enable/config save or
 *    upstream SWR diff (`addedIds`/`removedIds`), persisted in SQLite (`assistant.pluginModelLearning.v1`)
 *    and upserted into `MemoryMeshStore` under dedup key `plugin-cap:<pluginId>`.
 * 2. Continuous usage learning (`recordPluginToolOutcome`): hooked into `AssistantPluginRuntime`
 *    tool execution completion; records strictly sanitized reliability, EMA latency, scenarios,
 *    and concise Chinese notes with ZERO secrets or user prompts stored.
 * 3. Prompt-budget-safe injection (`buildLearnedPluginModelsContext`): returns `""` when no
 *    dynamic-model plugin is enabled with profiles, capped strictly at `<= 900` chars.
 */
import {
  PLUGIN_MODEL_LATENCY_EMA_ALPHA,
  PLUGIN_MODEL_LEARNING_MAX_OBSERVATIONS_PER_MODEL,
  PLUGIN_MODEL_LEARNING_PROMPT_MAX_CHARS,
  PLUGIN_MODEL_MAX_SCENARIOS,
  classifyPluginModelCapabilities,
  getOfficialAssistantPluginMeta,
  pluginCapabilityMemoryTopicKey,
  type PluginLearningApiResponse,
  type PluginModelCapabilityProfile,
  type PluginModelCatalogSnapshot,
  type PluginModelModality,
  type PluginModelUsageRecord,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import type { MemoryMeshStore } from "./memoryStore.ts";

const PLUGIN_MODEL_LEARNING_SETTING_KEY = "assistant.pluginModelLearning.v1";
const MAX_MODELS_IN_MEMORY_FACT = 6;
const MAX_MODELS_PER_PLUGIN_IN_PROMPT = 4;
const MS_PER_SECOND = 1000;
const MEMORY_MILESTONE_CALLS = new Set([1, 2, 3, 5, 10, 20, 40]);

interface StoredUsageObservation {
  ok: boolean;
  latencyMs: number;
  scenario: string;
  errorKind?: string;
  at: number;
}

interface StoredPluginLearningState {
  profilesByPlugin: Record<string, Record<string, PluginModelCapabilityProfile>>;
  usageByPlugin: Record<string, Record<string, PluginModelUsageRecord>>;
  observationsByKey: Record<string, StoredUsageObservation[]>;
  updatedAtByPlugin: Record<string, number>;
}

export interface PluginToolOutcomeInput {
  pluginId: string;
  toolName: string;
  modelId?: string;
  ok: boolean;
  latencyMs: number;
  errorMessage?: string;
  scenarioTag?: string;
  at?: number;
}

export interface PluginCapabilityLearnerOptions {
  store?: Store;
  memoryStore?: MemoryMeshStore;
  getDefaultModel?: (pluginId: string) => string | undefined;
  now?: () => number;
  log?: (msg: string) => void;
}

const SCENARIO_LABEL_ZH: Readonly<Record<string, string>> = {
  text2image: "文生图", image_edit: "改图", sticker: "表情贴纸", poster: "海报排版",
  portrait_photo: "写实人像", image_ref: "参考图生成", text2video: "文生视频",
  image2video: "图生视频", keyframes: "首尾帧视频", storyboard: "分镜规划",
  tts_speech: "语音合成", tts_zh: "中文配音",
};

const ERROR_KIND_LABEL_ZH: Readonly<Record<string, string>> = {
  unsupported_edit: "不支持改图", unsupported_model: "模型不可用", rate_limit: "触发限流",
  timeout: "请求超时", auth_error: "鉴权失败", content_policy: "安全审核拦截",
  network_error: "网络异常", upstream_5xx: "服务端异常", upstream_4xx: "请求参数不兼容",
  unknown_error: "调用失败",
};

function sanitizeScenarioTag(raw: string | undefined, toolName: string): string {
  const clean = (raw ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32);
  if (clean) return clean;
  if (toolName === "image_edit") return "image_edit";
  if (toolName === "image_generate") return "text2image";
  if (toolName === "video_generate") return "text2video";
  if (toolName === "video_storyboard") return "storyboard";
  if (toolName === "tts_speak") return "tts_speech";
  return toolName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32) || "general";
}

/** Converts arbitrary upstream error text into a bounded safe error category (0 secrets/URLs). */
export function classifySanitizedErrorKind(rawMessage: string | undefined): string {
  const text = (rawMessage ?? "").toLowerCase();
  if (!text) return "unknown_error";
  if (/(?:edit|edits).*(?:not\s+support|unsupport|invalid|not\s+found|404|400)|(?:not\s+support|unsupport).*edit|不支持改图/i.test(text)) return "unsupported_edit";
  if (/(?:model.*not\s+found|unknown\s+model|model.*not\s+exist|does\s+not\s+exist)/i.test(text)) return "unsupported_model";
  if (/(?:429|rate[\s_-]?limit|too\s+many\s+requests|quota|限流)/i.test(text)) return "rate_limit";
  if (/(?:timeout|timed\s*out|aborted|deadline|超时)/i.test(text)) return "timeout";
  if (/(?:401|403|unauthorized|forbidden|invalid.*key|auth|鉴权)/i.test(text)) return "auth_error";
  if (/(?:safety|policy|moderation|blocked|content_filter|审核)/i.test(text)) return "content_policy";
  if (/(?:500|502|503|504|bad\s+gateway|internal\s+server)/i.test(text)) return "upstream_5xx";
  if (/(?:400|404|422|bad\s+request|unprocessable)/i.test(text)) return "upstream_4xx";
  if (/(?:econn|enotfound|fetch\s+failed|network|socket|dns)/i.test(text)) return "network_error";
  return "unknown_error";
}

const modalityForPlugin = (pluginId: string): PluginModelModality =>
  getOfficialAssistantPluginMeta(pluginId)?.configFields?.find((f) => f.dynamicModels)?.dynamicModels?.modality ?? "chat";

const formatLatencySec = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return "0.1s";
  const sec = ms / MS_PER_SECOND;
  return sec >= 10 ? `${Math.round(sec)}s` : `${sec.toFixed(1)}s`;
};

const scenarioLabel = (tag: string): string => SCENARIO_LABEL_ZH[tag] ?? tag;
const sameStringList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

function synthesizeLearnedNoteZh(rec: {
  okCalls: number;
  totalCalls: number;
  avgLatencyMs: number;
  bestScenarios: readonly string[];
  avoidScenarios: readonly string[];
  lastErrorKind?: string;
}): string {
  const parts = [`实测 ${rec.okCalls}/${rec.totalCalls} 成功`, `平均 ${formatLatencySec(rec.avgLatencyMs)}`];
  if (rec.bestScenarios.length > 0) parts.push(`擅长${rec.bestScenarios.slice(0, 2).map(scenarioLabel).join("与")}`);
  if (rec.avoidScenarios.length > 0) {
    const reason = rec.lastErrorKind ? ERROR_KIND_LABEL_ZH[rec.lastErrorKind] : undefined;
    parts.push(`暂避${rec.avoidScenarios.slice(0, 2).map(scenarioLabel).join("、")}${reason ? `（${reason}）` : ""}`);
  }
  return parts.join("，");
}

export class PluginCapabilityLearner {
  private readonly store?: Store;
  private readonly memoryStore?: MemoryMeshStore;
  private readonly getDefaultModel?: (pluginId: string) => string | undefined;
  private readonly nowFn: () => number;
  private readonly log?: (msg: string) => void;
  private state: StoredPluginLearningState;

  constructor(opts: PluginCapabilityLearnerOptions = {}) {
    this.store = opts.store;
    this.memoryStore = opts.memoryStore;
    this.getDefaultModel = opts.getDefaultModel;
    this.nowFn = opts.now ?? (() => Date.now());
    this.log = opts.log;
    const raw = this.store?.getSetting<Partial<StoredPluginLearningState>>(PLUGIN_MODEL_LEARNING_SETTING_KEY);
    this.state = raw && typeof raw === "object" && !Array.isArray(raw)
      ? {
          profilesByPlugin: raw.profilesByPlugin && typeof raw.profilesByPlugin === "object" ? raw.profilesByPlugin : {},
          usageByPlugin: raw.usageByPlugin && typeof raw.usageByPlugin === "object" ? raw.usageByPlugin : {},
          observationsByKey: raw.observationsByKey && typeof raw.observationsByKey === "object" ? raw.observationsByKey : {},
          updatedAtByPlugin: raw.updatedAtByPlugin && typeof raw.updatedAtByPlugin === "object" ? raw.updatedAtByPlugin : {},
        }
      : { profilesByPlugin: {}, usageByPlugin: {}, observationsByKey: {}, updatedAtByPlugin: {} };
  }

  private persist(): void { this.store?.putSetting(PLUGIN_MODEL_LEARNING_SETTING_KEY, this.state); }

  private syncMemoryForPlugin(pluginId: string, evolutionReason: string, nowMs: number): void {
    if (!this.memoryStore) return;
    const meta = getOfficialAssistantPluginMeta(pluginId);
    const pluginLabel = meta?.nameZh ?? pluginId;
    const modality = modalityForPlugin(pluginId);
    const profiles = this.listProfiles(pluginId).filter((p) => !p.deprecated);
    const usageMap = this.state.usageByPlugin[pluginId] ?? {};
    const usageList = Object.values(usageMap);
    if (profiles.length === 0 && usageList.length === 0) return;

    const seen = new Set<string>();
    const orderedIds: string[] = [];
    for (const u of [...usageList].sort((a, b) => b.okCalls / Math.max(1, b.totalCalls) - a.okCalls / Math.max(1, a.totalCalls) || b.totalCalls - a.totalCalls)) {
      if (!seen.has(u.modelId)) { seen.add(u.modelId); orderedIds.push(u.modelId); }
    }
    for (const p of profiles) {
      if (!seen.has(p.modelId)) { seen.add(p.modelId); orderedIds.push(p.modelId); }
    }

    const segments = orderedIds.slice(0, MAX_MODELS_IN_MEMORY_FACT).map((modelId) => {
      const trait = this.state.profilesByPlugin[pluginId]?.[modelId]?.strengthsZh ?? "上游可用模型";
      const use = usageMap[modelId];
      return use ? `${modelId}（${trait}；${use.learnedNoteZh}）` : `${modelId}（${trait}）`;
    });
    try {
      this.memoryStore.create(
        {
          fact: `插件「${pluginLabel}（${pluginId}）」已记录 ${profiles.length || orderedIds.length} 个模型能力：${segments.join("；")}`,
          summary: `${pluginLabel} 模型能力与实测档案（${orderedIds.length} 个模型）`,
          category: "plugin_capability",
          tags: ["plugin-capability", pluginId, modality],
          temporalKind: "understanding",
          authority: "assistant",
          topicKey: pluginCapabilityMemoryTopicKey(pluginId),
          evolutionReason,
        },
        { nowMs, defaultAuthority: "assistant", skipAutoLinks: true },
      );
    } catch (err) {
      this.log?.(`plugin-learning: memory upsert skipped for ${pluginId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  profilePluginCatalog(
    pluginId: string,
    snapshot: PluginModelCatalogSnapshot,
    opts: { reason?: string; nowMs?: number } = {},
  ): PluginModelCapabilityProfile[] {
    const now = opts.nowMs ?? this.nowFn();
    const modality = modalityForPlugin(pluginId);
    const prevMap = this.state.profilesByPlugin[pluginId] ?? {};
    const nextMap: Record<string, PluginModelCapabilityProfile> = {};
    const activeIds = new Set<string>();

    for (const opt of snapshot.models) {
      activeIds.add(opt.id);
      const trait = classifyPluginModelCapabilities(opt.id, opt.modality ?? modality);
      nextMap[opt.id] = {
        pluginId,
        modelId: opt.id,
        modality: opt.modality ?? modality,
        capabilities: opt.capabilities.length > 0 ? [...opt.capabilities] : trait.capabilities,
        strengthsZh: opt.strengthsZh || trait.strengthsZh,
        bestFor: opt.bestFor.length > 0 ? [...opt.bestFor] : trait.bestFor,
        profiledAt: now,
        source: opt.source,
      };
    }

    const usageMap = this.state.usageByPlugin[pluginId] ?? {};
    for (const [oldId, oldProfile] of Object.entries(prevMap)) {
      if (!activeIds.has(oldId) && usageMap[oldId]) {
        nextMap[oldId] = { ...oldProfile, deprecated: true, profiledAt: now };
      }
    }

    this.state.profilesByPlugin[pluginId] = nextMap;
    this.state.updatedAtByPlugin[pluginId] = now;
    this.persist();

    const reason = opts.reason ??
      (snapshot.addedIds.length > 0 || snapshot.removedIds.length > 0
        ? `上游模型更新（+${snapshot.addedIds.length}/-${snapshot.removedIds.length}）`
        : "插件模型目录建档");
    this.syncMemoryForPlugin(pluginId, reason, now);
    return this.listProfiles(pluginId);
  }

  recordPluginToolOutcome(input: PluginToolOutcomeInput): PluginModelUsageRecord | null {
    const pluginId = input.pluginId.trim();
    const modelId = (input.modelId ?? "").trim();
    if (!pluginId || !modelId) return null;

    const now = input.at ?? this.nowFn();
    const latencyMs = Math.max(0, Math.round(Number.isFinite(input.latencyMs) ? input.latencyMs : 0));
    const scenario = sanitizeScenarioTag(input.scenarioTag, input.toolName);
    const errorKind = input.ok ? undefined : classifySanitizedErrorKind(input.errorMessage);

    if (!this.state.profilesByPlugin[pluginId]) this.state.profilesByPlugin[pluginId] = {};
    if (!this.state.profilesByPlugin[pluginId]![modelId]) {
      const modality = modalityForPlugin(pluginId);
      const trait = classifyPluginModelCapabilities(modelId, modality);
      this.state.profilesByPlugin[pluginId]![modelId] = {
        pluginId, modelId, modality, capabilities: trait.capabilities,
        strengthsZh: trait.strengthsZh, bestFor: trait.bestFor, profiledAt: now, source: "fallback",
      };
    }

    const obsKey = `${pluginId}::${modelId}`;
    const nextObs: StoredUsageObservation[] = [
      ...(this.state.observationsByKey[obsKey] ?? []),
      { ok: input.ok, latencyMs, scenario, ...(errorKind ? { errorKind } : {}), at: now },
    ].slice(-PLUGIN_MODEL_LEARNING_MAX_OBSERVATIONS_PER_MODEL);
    this.state.observationsByKey[obsKey] = nextObs;

    const prevRec = this.state.usageByPlugin[pluginId]?.[modelId];
    const totalCalls = (prevRec?.totalCalls ?? 0) + 1;
    const okCalls = (prevRec?.okCalls ?? 0) + (input.ok ? 1 : 0);
    const failCalls = (prevRec?.failCalls ?? 0) + (input.ok ? 0 : 1);
    const avgLatencyMs = prevRec && prevRec.totalCalls > 0
      ? Math.round(prevRec.avgLatencyMs * (1 - PLUGIN_MODEL_LATENCY_EMA_ALPHA) + latencyMs * PLUGIN_MODEL_LATENCY_EMA_ALPHA)
      : latencyMs;

    const scenarioStats = new Map<string, { ok: number; fail: number }>();
    for (const obs of nextObs) {
      const slot = scenarioStats.get(obs.scenario) ?? { ok: 0, fail: 0 };
      if (obs.ok) slot.ok += 1;
      else slot.fail += 1;
      scenarioStats.set(obs.scenario, slot);
    }

    const bestScenarios = [...scenarioStats.entries()]
      .filter(([, s]) => s.ok >= 1 && s.ok >= s.fail)
      .sort((a, b) => b[1].ok - a[1].ok || a[0].localeCompare(b[0]))
      .slice(0, PLUGIN_MODEL_MAX_SCENARIOS)
      .map(([tag]) => tag);
    const avoidScenarios = [...scenarioStats.entries()]
      .filter(([, s]) => s.fail >= 1 && s.fail > s.ok)
      .sort((a, b) => b[1].fail - a[1].fail || a[0].localeCompare(b[0]))
      .slice(0, PLUGIN_MODEL_MAX_SCENARIOS)
      .map(([tag]) => tag);

    const effectiveLastErrorKind = errorKind ?? (avoidScenarios.length > 0 ? prevRec?.lastErrorKind : undefined);
    const record: PluginModelUsageRecord = {
      pluginId, modelId, totalCalls, okCalls, failCalls, avgLatencyMs, lastUsedAt: now,
      lastOutcome: input.ok ? "ok" : "error",
      ...(effectiveLastErrorKind ? { lastErrorKind: effectiveLastErrorKind } : {}),
      bestScenarios, avoidScenarios,
      learnedNoteZh: synthesizeLearnedNoteZh({ okCalls, totalCalls, avgLatencyMs, bestScenarios, avoidScenarios, lastErrorKind: effectiveLastErrorKind }),
    };

    if (!this.state.usageByPlugin[pluginId]) this.state.usageByPlugin[pluginId] = {};
    this.state.usageByPlugin[pluginId]![modelId] = record;
    this.state.updatedAtByPlugin[pluginId] = now;
    this.persist();

    const scenarioChanged = !prevRec || !sameStringList(prevRec.bestScenarios, record.bestScenarios) || !sameStringList(prevRec.avoidScenarios, record.avoidScenarios);
    if (!input.ok || scenarioChanged || MEMORY_MILESTONE_CALLS.has(totalCalls)) {
      this.syncMemoryForPlugin(pluginId, `实测调用学习（${modelId} ${record.okCalls}/${record.totalCalls}）`, now);
    }
    return record;
  }

  listProfiles(pluginId: string): PluginModelCapabilityProfile[] {
    const usageMap = this.state.usageByPlugin[pluginId] ?? {};
    return Object.values(this.state.profilesByPlugin[pluginId] ?? {}).sort((a, b) =>
      (Number(Boolean(a.deprecated)) - Number(Boolean(b.deprecated))) ||
      ((usageMap[b.modelId]?.totalCalls ?? 0) - (usageMap[a.modelId]?.totalCalls ?? 0)) ||
      a.modelId.localeCompare(b.modelId),
    );
  }

  listUsage(pluginId: string): PluginModelUsageRecord[] {
    return Object.values(this.state.usageByPlugin[pluginId] ?? {}).sort((a, b) => b.lastUsedAt - a.lastUsedAt || b.totalCalls - a.totalCalls);
  }

  getPluginLearning(pluginId: string): PluginLearningApiResponse {
    return {
      pluginId,
      profiles: this.listProfiles(pluginId),
      usage: this.listUsage(pluginId),
      updatedAt: this.state.updatedAtByPlugin[pluginId] ?? 0,
      memoryTopicKey: pluginCapabilityMemoryTopicKey(pluginId),
    };
  }

  resetPluginLearning(pluginId: string): PluginLearningApiResponse {
    const now = this.nowFn();
    delete this.state.usageByPlugin[pluginId];
    for (const key of Object.keys(this.state.observationsByKey)) {
      if (key.startsWith(`${pluginId}::`)) delete this.state.observationsByKey[key];
    }
    const profMap = this.state.profilesByPlugin[pluginId];
    if (profMap) {
      for (const [modelId, prof] of Object.entries(profMap)) {
        if (prof.deprecated) delete profMap[modelId];
      }
    }
    this.state.updatedAtByPlugin[pluginId] = now;
    this.persist();
    this.syncMemoryForPlugin(pluginId, "重置实测学习记录", now);
    return this.getPluginLearning(pluginId);
  }

  /**
   * Builds a strictly bounded Chinese summary of enabled dynamic-model plugins' learned
   * capabilities & empirical performance for runtime assistant prompt injection.
   */
  buildLearnedPluginModelsContext(
    enabledPlugins: Partial<Record<string, boolean>>,
    maxChars = PLUGIN_MODEL_LEARNING_PROMPT_MAX_CHARS,
  ): string {
    const hardCap = Math.max(0, Math.min(Math.floor(maxChars), PLUGIN_MODEL_LEARNING_PROMPT_MAX_CHARS));
    if (hardCap === 0) return "";
    const header = "## 已学到的插件模型能力（按需传 model 参数择优选用）";
    const pluginIds = Object.keys(enabledPlugins)
      .filter((id) => enabledPlugins[id] === true && Boolean(getOfficialAssistantPluginMeta(id)?.configFields?.some((f) => f.dynamicModels)))
      .sort();

    const lines: string[] = [];
    for (const pluginId of pluginIds) {
      const profiles = this.listProfiles(pluginId).filter((p) => !p.deprecated);
      const usageMap = this.state.usageByPlugin[pluginId] ?? {};
      if (profiles.length === 0 && Object.keys(usageMap).length === 0) continue;

      const label = getOfficialAssistantPluginMeta(pluginId)?.nameZh ?? pluginId;
      const defaultModel = this.getDefaultModel?.(pluginId)?.trim();
      const rankedIds: string[] = [];
      const seen = new Set<string>();
      for (const u of Object.values(usageMap).sort((a, b) => (b.okCalls / Math.max(1, b.totalCalls) - a.okCalls / Math.max(1, a.totalCalls)) || (a.avgLatencyMs - b.avgLatencyMs))) {
        if (!seen.has(u.modelId)) { seen.add(u.modelId); rankedIds.push(u.modelId); }
      }
      for (const p of profiles) {
        if (!seen.has(p.modelId)) { seen.add(p.modelId); rankedIds.push(p.modelId); }
      }
      const items = rankedIds.slice(0, MAX_MODELS_PER_PLUGIN_IN_PROMPT).map((modelId) => {
        const use = usageMap[modelId];
        if (use) return `${modelId}（${use.learnedNoteZh}）`;
        const bestStr = this.state.profilesByPlugin[pluginId]?.[modelId]?.bestFor.slice(0, 2).join("/") ?? "";
        return bestStr ? `${modelId}（擅长${bestStr}）` : modelId;
      });
      if (items.length > 0) lines.push(`${defaultModel ? `- ${label}（默认 ${defaultModel}）：` : `- ${label}：`}${items.join("；")}`);
    }

    if (lines.length === 0) return "";
    let out = header;
    for (const line of lines) {
      const candidate = `${out}\n${line}`;
      if (candidate.length <= hardCap) out = candidate;
      else {
        const remaining = hardCap - out.length - 2;
        if (remaining > 16) out = `${out}\n${line.slice(0, remaining)}…`;
        break;
      }
    }
    return out.length <= hardCap ? out : out.slice(0, hardCap);
  }
}
