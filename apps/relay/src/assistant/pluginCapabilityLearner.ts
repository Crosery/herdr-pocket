/**
 * Assistant Proactive Plugin Model Capability Profiling & Usage-Driven Learning Engine.
 *
 * Security & ranking invariants:
 * - Every `modelId`, `defaultModel`, `strengthsZh`, and `learnedNoteZh` is sanitized into a safe
 *   single-line string (zero `\r`, `\n`, `#`, `<`, `>`, backticks) before entering SQLite,
 *   `MemoryMeshStore`, or the assistant system prompt.
 * - Ranking prioritizes empirical reliability/usage > `modalityMatch === true` & `rankScore` desc
 *   > non-matching models so aggregator gateways never bury media models behind alphabetical chat IDs.
 * - `resetPluginLearning` clears `usage`, observations, and `fallback` profiles, and deletes the
 *   `plugin-cap:<pluginId>` memory node when no upstream catalog profiles remain.
 */
import {
  ASSISTANT_MEMORY_LIMITS,
  PLUGIN_MODEL_LATENCY_EMA_ALPHA,
  PLUGIN_MODEL_LEARNING_MAX_OBSERVATIONS_PER_MODEL,
  PLUGIN_MODEL_LEARNING_PROMPT_MAX_CHARS,
  PLUGIN_MODEL_MAX_SCENARIOS,
  classifyPluginModelCapabilities,
  getOfficialAssistantPluginMeta,
  pluginCapabilityMemoryTopicKey,
  sanitizeSafePluginModelId,
  sanitizeSafePromptText,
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
const WHOLE_SECOND_DISPLAY_THRESHOLD_SEC = 10;
const MAX_SCENARIO_TAG_CHARS = 32;
const PROMPT_MAX_BEST_FOR_TAGS = 2;
const PROMPT_MAX_NOTE_SCENARIOS = 2;
const PROMPT_TRUNCATION_RESERVE_CHARS = 2;
const PROMPT_MIN_TRUNCATED_LINE_CHARS = 16;
const MAX_STRENGTH_TEXT_CHARS = 120;
const MAX_BEST_FOR_TAG_CHARS = 24;
const MEMORY_MILESTONE_CALLS = new Set([1, 2, 3, 5, 10, 20, 40]);

interface StoredUsageObservation { ok: boolean; latencyMs: number; scenario: string; errorKind?: string; at: number; }
interface StoredPluginLearningState {
  profilesByPlugin: Record<string, Record<string, PluginModelCapabilityProfile>>;
  usageByPlugin: Record<string, Record<string, PluginModelUsageRecord>>;
  observationsByKey: Record<string, StoredUsageObservation[]>;
  updatedAtByPlugin: Record<string, number>;
}

export interface PluginToolOutcomeInput {
  pluginId: string; toolName: string; modelId?: string; ok: boolean;
  latencyMs: number; errorMessage?: string; scenarioTag?: string; at?: number;
}

export interface PluginCapabilityLearnerOptions {
  store?: Store; memoryStore?: MemoryMeshStore;
  getDefaultModel?: (pluginId: string) => string | undefined;
  now?: () => number; log?: (msg: string) => void;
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
  const clean = (raw ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, MAX_SCENARIO_TAG_CHARS);
  if (clean) return clean;
  if (toolName === "image_edit") return "image_edit";
  if (toolName === "image_generate") return "text2image";
  if (toolName === "video_generate") return "text2video";
  if (toolName === "video_storyboard") return "storyboard";
  if (toolName === "tts_speak") return "tts_speech";
  return toolName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, MAX_SCENARIO_TAG_CHARS) || "general";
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
  return sec >= WHOLE_SECOND_DISPLAY_THRESHOLD_SEC ? `${Math.round(sec)}s` : `${sec.toFixed(1)}s`;
};

const scenarioLabel = (tag: string): string => SCENARIO_LABEL_ZH[tag] ?? tag;
const sameStringList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

function synthesizeLearnedNoteZh(rec: {
  okCalls: number; totalCalls: number; avgLatencyMs: number;
  bestScenarios: readonly string[]; avoidScenarios: readonly string[]; lastErrorKind?: string;
}): string {
  const parts = [`实测 ${rec.okCalls}/${rec.totalCalls} 成功`, `平均 ${formatLatencySec(rec.avgLatencyMs)}`];
  if (rec.bestScenarios.length > 0) parts.push(`擅长${rec.bestScenarios.slice(0, PROMPT_MAX_NOTE_SCENARIOS).map(scenarioLabel).join("与")}`);
  if (rec.avoidScenarios.length > 0) {
    const reason = rec.lastErrorKind ? ERROR_KIND_LABEL_ZH[rec.lastErrorKind] : undefined;
    parts.push(`暂避${rec.avoidScenarios.slice(0, PROMPT_MAX_NOTE_SCENARIOS).map(scenarioLabel).join("、")}${reason ? `（${reason}）` : ""}`);
  }
  return parts.join("，");
}

function resolveProfileRankMeta(profile: PluginModelCapabilityProfile, fallbackModality: PluginModelModality): { match: boolean; score: number } {
  if (typeof profile.modalityMatch === "boolean" && typeof profile.rankScore === "number") {
    return { match: profile.modalityMatch, score: profile.rankScore };
  }
  const trait = classifyPluginModelCapabilities(profile.modelId, profile.modality ?? fallbackModality);
  return {
    match: typeof profile.modalityMatch === "boolean" ? profile.modalityMatch : trait.modalityMatch,
    score: typeof profile.rankScore === "number" ? profile.rankScore : trait.rankScore,
  };
}

function sortProfilesByRelevance(
  profiles: readonly PluginModelCapabilityProfile[],
  usageMap: Readonly<Record<string, PluginModelUsageRecord>>,
  fallbackModality: PluginModelModality,
): PluginModelCapabilityProfile[] {
  return [...profiles].sort((a, b) => {
    const depDiff = Number(Boolean(a.deprecated)) - Number(Boolean(b.deprecated));
    if (depDiff !== 0) return depDiff;
    const uA = usageMap[a.modelId];
    const uB = usageMap[b.modelId];
    const hasUA = Boolean(uA && uA.totalCalls > 0);
    const hasUB = Boolean(uB && uB.totalCalls > 0);
    if (hasUA !== hasUB) return Number(hasUB) - Number(hasUA);
    if (hasUA && hasUB && uA && uB) {
      const rateDiff = uB.okCalls / Math.max(1, uB.totalCalls) - uA.okCalls / Math.max(1, uA.totalCalls);
      if (rateDiff !== 0) return rateDiff;
      if (uB.totalCalls !== uA.totalCalls) return uB.totalCalls - uA.totalCalls;
      if (uA.avgLatencyMs !== uB.avgLatencyMs) return uA.avgLatencyMs - uB.avgLatencyMs;
    }
    const rA = resolveProfileRankMeta(a, fallbackModality);
    const rB = resolveProfileRankMeta(b, fallbackModality);
    const matchDiff = Number(rB.match) - Number(rA.match);
    if (matchDiff !== 0) return matchDiff;
    if (rB.score !== rA.score) return rB.score - rA.score;
    return a.modelId.localeCompare(b.modelId);
  });
}

export class PluginCapabilityLearner {
  private readonly store?: Store;
  private readonly memoryStore?: MemoryMeshStore;
  private readonly getDefaultModel?: (pluginId: string) => string | undefined;
  private readonly nowFn: () => number;
  private readonly log?: (msg: string) => void;
  private state: StoredPluginLearningState;

  constructor(opts: PluginCapabilityLearnerOptions = {}) {
    this.store = opts.store; this.memoryStore = opts.memoryStore; this.getDefaultModel = opts.getDefaultModel;
    this.nowFn = opts.now ?? (() => Date.now()); this.log = opts.log;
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

  private deleteMemoryForPlugin(pluginId: string, nowMs: number): void {
    if (!this.memoryStore) return;
    const topicKey = pluginCapabilityMemoryTopicKey(pluginId);
    try {
      const existing = this.memoryStore.list({ limit: ASSISTANT_MEMORY_LIMITS.maxNodes, nowMs }).nodes.filter((n) => n.topicKey === topicKey);
      for (const node of existing) this.memoryStore.delete(node.id, { nowMs });
    } catch (err) {
      this.log?.(`plugin-learning: memory delete skipped for ${pluginId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private syncMemoryForPlugin(pluginId: string, evolutionReason: string, nowMs: number): void {
    if (!this.memoryStore) return;
    const meta = getOfficialAssistantPluginMeta(pluginId);
    const pluginLabel = meta?.nameZh ?? pluginId;
    const modality = modalityForPlugin(pluginId);
    const profiles = this.listProfiles(pluginId).filter((p) => !p.deprecated);
    const usageMap = this.state.usageByPlugin[pluginId] ?? {};
    if (profiles.length === 0 && Object.keys(usageMap).length === 0) {
      this.deleteMemoryForPlugin(pluginId, nowMs);
      return;
    }

    const orderedIds = this.orderedModelIdsForPlugin(pluginId, profiles, usageMap);
    const segments = orderedIds.slice(0, MAX_MODELS_IN_MEMORY_FACT).map((modelId) => {
      const safeId = sanitizeSafePluginModelId(modelId);
      const trait = sanitizeSafePromptText(this.state.profilesByPlugin[pluginId]?.[modelId]?.strengthsZh ?? "上游可用模型", MAX_STRENGTH_TEXT_CHARS);
      const use = usageMap[modelId];
      const safeNote = use ? sanitizeSafePromptText(use.learnedNoteZh, MAX_STRENGTH_TEXT_CHARS) : "";
      return safeNote ? `${safeId}（${trait}；${safeNote}）` : `${safeId}（${trait}）`;
    });
    try {
      this.memoryStore.create(
        {
          fact: sanitizeSafePromptText(`插件「${pluginLabel}（${pluginId}）」已记录 ${profiles.length || orderedIds.length} 个模型能力：${segments.join("；")}`, ASSISTANT_MEMORY_LIMITS.maxFactChars),
          summary: sanitizeSafePromptText(`${pluginLabel} 模型能力与实测档案（${orderedIds.length} 个模型）`, ASSISTANT_MEMORY_LIMITS.maxSummaryChars),
          category: "plugin_capability",
          tags: ["plugin-capability", pluginId, modality],
          temporalKind: "understanding",
          authority: "assistant",
          topicKey: pluginCapabilityMemoryTopicKey(pluginId),
          evolutionReason: sanitizeSafePromptText(evolutionReason, MAX_STRENGTH_TEXT_CHARS),
        },
        { nowMs, defaultAuthority: "assistant", skipAutoLinks: true },
      );
    } catch (err) {
      this.log?.(`plugin-learning: memory upsert skipped for ${pluginId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private orderedModelIdsForPlugin(
    pluginId: string,
    activeProfiles: readonly PluginModelCapabilityProfile[],
    usageMap: Readonly<Record<string, PluginModelUsageRecord>>,
  ): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of sortProfilesByRelevance(activeProfiles, usageMap, modalityForPlugin(pluginId))) {
      if (!seen.has(p.modelId)) { seen.add(p.modelId); out.push(p.modelId); }
    }
    const sortedUsageOnly = Object.values(usageMap)
      .filter((u) => !seen.has(u.modelId))
      .sort((a, b) => (b.okCalls / Math.max(1, b.totalCalls) - a.okCalls / Math.max(1, a.totalCalls)) || (b.totalCalls - a.totalCalls) || (a.avgLatencyMs - b.avgLatencyMs));
    for (const u of sortedUsageOnly) { seen.add(u.modelId); out.push(u.modelId); }
    return out;
  }

  /** Builds pure in-memory capability profiles for ephemeral draft preview (ZERO state/SQLite/memory mutation). */
  buildPreviewProfiles(pluginId: string, snapshot: PluginModelCatalogSnapshot, nowMs = this.nowFn()): PluginModelCapabilityProfile[] {
    const modality = modalityForPlugin(pluginId);
    const list: PluginModelCapabilityProfile[] = [];
    for (const opt of snapshot.models) {
      const safeId = sanitizeSafePluginModelId(opt.id);
      if (!safeId) continue;
      const trait = classifyPluginModelCapabilities(safeId, opt.modality ?? modality);
      list.push({
        pluginId,
        modelId: safeId,
        modality: opt.modality ?? modality,
        modalityMatch: typeof opt.modalityMatch === "boolean" ? opt.modalityMatch : trait.modalityMatch,
        rankScore: typeof opt.rankScore === "number" ? opt.rankScore : trait.rankScore,
        capabilities: opt.capabilities.length > 0 ? [...opt.capabilities] : trait.capabilities,
        strengthsZh: sanitizeSafePromptText(opt.strengthsZh || trait.strengthsZh, MAX_STRENGTH_TEXT_CHARS),
        bestFor: (opt.bestFor.length > 0 ? opt.bestFor : trait.bestFor).map((t) => sanitizeSafePromptText(t, MAX_BEST_FOR_TAG_CHARS)).filter(Boolean),
        profiledAt: nowMs,
        source: opt.source,
      });
    }
    return sortProfilesByRelevance(list, this.state.usageByPlugin[pluginId] ?? {}, modality);
  }

  profilePluginCatalog(
    pluginId: string,
    snapshot: PluginModelCatalogSnapshot,
    opts: { reason?: string; nowMs?: number } = {},
  ): PluginModelCapabilityProfile[] {
    const now = opts.nowMs ?? this.nowFn();
    const prevMap = this.state.profilesByPlugin[pluginId] ?? {};
    const nextMap: Record<string, PluginModelCapabilityProfile> = {};
    const activeIds = new Set<string>();
    for (const prof of this.buildPreviewProfiles(pluginId, snapshot, now)) {
      activeIds.add(prof.modelId);
      nextMap[prof.modelId] = prof;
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
    const modelId = sanitizeSafePluginModelId(input.modelId);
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
        pluginId, modelId, modality, modalityMatch: trait.modalityMatch, rankScore: trait.rankScore,
        capabilities: trait.capabilities, strengthsZh: trait.strengthsZh, bestFor: trait.bestFor,
        profiledAt: now, source: "fallback",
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
      if (obs.ok) slot.ok += 1; else slot.fail += 1;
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

  hasProfiles(pluginId: string): boolean {
    return Object.values(this.state.profilesByPlugin[pluginId] ?? {}).some((p) => !p.deprecated);
  }

  listProfiles(pluginId: string): PluginModelCapabilityProfile[] {
    return sortProfilesByRelevance(
      Object.values(this.state.profilesByPlugin[pluginId] ?? {}),
      this.state.usageByPlugin[pluginId] ?? {},
      modalityForPlugin(pluginId),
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
        if (prof.deprecated || prof.source === "fallback") delete profMap[modelId];
      }
      if (Object.keys(profMap).length === 0) delete this.state.profilesByPlugin[pluginId];
    }
    this.state.updatedAtByPlugin[pluginId] = now;
    this.persist();
    if (this.listProfiles(pluginId).length === 0) {
      this.deleteMemoryForPlugin(pluginId, now);
    } else {
      this.syncMemoryForPlugin(pluginId, "重置实测学习记录", now);
    }
    return this.getPluginLearning(pluginId);
  }

  /**
   * Builds a strictly bounded, injection-safe Chinese summary of enabled dynamic-model plugins'
   * learned capabilities & empirical performance for runtime assistant prompt injection.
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
      const defaultModel = sanitizeSafePluginModelId(this.getDefaultModel?.(pluginId));
      const rankedIds = this.orderedModelIdsForPlugin(pluginId, profiles, usageMap);
      const items = rankedIds.slice(0, MAX_MODELS_PER_PLUGIN_IN_PROMPT).map((modelId) => {
        const safeId = sanitizeSafePluginModelId(modelId);
        const use = usageMap[modelId];
        if (use) return `${safeId}（${sanitizeSafePromptText(use.learnedNoteZh, MAX_STRENGTH_TEXT_CHARS)}）`;
        const bestStr = (this.state.profilesByPlugin[pluginId]?.[modelId]?.bestFor ?? [])
          .slice(0, PROMPT_MAX_BEST_FOR_TAGS)
          .map((t) => sanitizeSafePromptText(t, MAX_BEST_FOR_TAG_CHARS))
          .filter(Boolean)
          .join("/");
        return bestStr ? `${safeId}（擅长${bestStr}）` : safeId;
      }).filter(Boolean);
      if (items.length > 0) lines.push(`${defaultModel ? `- ${label}（默认 ${defaultModel}）：` : `- ${label}：`}${items.join("；")}`);
    }

    if (lines.length === 0) return "";
    let out = header;
    for (const line of lines) {
      const candidate = `${out}\n${line}`;
      if (candidate.length <= hardCap) out = candidate;
      else {
        const remaining = hardCap - out.length - PROMPT_TRUNCATION_RESERVE_CHARS;
        if (remaining > PROMPT_MIN_TRUNCATED_LINE_CHARS) out = `${out}\n${line.slice(0, remaining)}…`;
        break;
      }
    }
    return out.length <= hardCap ? out : out.slice(0, hardCap);
  }
}
