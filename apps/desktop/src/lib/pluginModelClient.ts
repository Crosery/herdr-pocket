/**
 * Desktop/HarmonyOS REST client for Plugin Dynamic Models & Assistant Capability Learning.
 * Kept isolated from `assistant.ts` to preserve modular ownership and ratchet budgets.
 */
import {
  PLUGIN_MODEL_CATALOG_STALE_MS,
  classifyPluginModelCapabilities,
  getOfficialAssistantPluginMeta,
  normalizePluginLearningApiResponse,
  normalizePluginModelsApiResponse,
  pluginCapabilityMemoryTopicKey,
  type PluginLearningApiResponse,
  type PluginModelCapabilityProfile,
  type PluginModelCatalogSnapshot,
  type PluginModelFetchDraftRequest,
  type PluginModelModality,
  type PluginModelOption,
  type PluginModelsApiResponse,
  type PluginModelUsageRecord,
} from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { getActiveToken, restRequest } from "./relay";
import { settingsStore } from "./store";

const PLUGIN_MODEL_API_TIMEOUT_MS = 15_000;
const DEMO_USAGE_TOTAL_CALLS = 4;
const DEMO_USAGE_AVG_LATENCY_MS = 2400;

interface MockPluginModelState {
  catalog: PluginModelCatalogSnapshot | null;
  profiles: PluginModelCapabilityProfile[];
  usage: PluginModelUsageRecord[];
  updatedAt: number;
}

const DEMO_MODELS_BY_MODALITY: Readonly<Record<PluginModelModality, readonly { id: string; label: string }[]>> = {
  image: [
    { id: "gpt-image-1", label: "gpt-image-1" },
    { id: "imagen-3.0-generate-002", label: "Imagen 3 (imagen-3.0-generate-002)" },
    { id: "flux-1.1-pro", label: "FLUX 1.1 Pro (flux-1.1-pro)" },
    { id: "gemini-2.5-flash-image", label: "Gemini Flash Image (gemini-2.5-flash-image)" },
    { id: "custom-gateway-v2", label: "custom-gateway-v2" },
  ],
  video: [
    { id: "veo-2.0-generate-001", label: "Veo 2 (veo-2.0-generate-001)" },
    { id: "kling-v2-master", label: "Kling v2 Master (kling-v2-master)" },
    { id: "seedance-1.0-pro", label: "Seedance Pro (seedance-1.0-pro)" },
    { id: "custom-video-router", label: "custom-video-router" },
  ],
  audio: [
    { id: "gpt-4o-mini-tts", label: "gpt-4o-mini-tts" },
    { id: "tts-1-hd", label: "tts-1-hd" },
    { id: "cosyvoice-v2", label: "CosyVoice v2 (cosyvoice-v2)" },
    { id: "tts-1", label: "tts-1" },
  ],
  chat: [{ id: "gpt-4o-mini", label: "gpt-4o-mini" }],
};

const mockStoreByPlugin = new Map<string, MockPluginModelState>();

function modalityForPlugin(pluginId: string): PluginModelModality {
  const meta = getOfficialAssistantPluginMeta(pluginId);
  return meta?.configFields?.find((f) => f.dynamicModels)?.dynamicModels?.modality ?? "image";
}

function buildDemoState(pluginId: string, provider: string): MockPluginModelState {
  const now = Date.now();
  const modality = modalityForPlugin(pluginId);
  const raw = DEMO_MODELS_BY_MODALITY[modality] ?? DEMO_MODELS_BY_MODALITY.image;
  const models: PluginModelOption[] = raw.map((item) => {
    const trait = classifyPluginModelCapabilities(item.id, modality);
    return {
      id: item.id, label: item.label, modality, modalityMatch: trait.modalityMatch, rankScore: trait.rankScore,
      capabilities: trait.capabilities, strengthsZh: trait.strengthsZh, bestFor: trait.bestFor,
      source: "upstream", addedAt: now,
    };
  });
  const catalog: PluginModelCatalogSnapshot = {
    pluginId, provider, endpointFingerprint: `demo-${pluginId}`, models,
    fetchedAt: now, nextRefreshAt: now + PLUGIN_MODEL_CATALOG_STALE_MS,
    addedIds: models.map((m) => m.id), removedIds: [],
  };
  const profiles: PluginModelCapabilityProfile[] = models.map((m) => ({
    pluginId, modelId: m.id, modality: m.modality, modalityMatch: m.modalityMatch, rankScore: m.rankScore,
    capabilities: m.capabilities, strengthsZh: m.strengthsZh, bestFor: m.bestFor, profiledAt: now, source: m.source,
  }));
  const firstId = models[0]?.id ?? "gpt-image-1";
  const usage: PluginModelUsageRecord[] = [
    {
      pluginId, modelId: firstId, totalCalls: DEMO_USAGE_TOTAL_CALLS, okCalls: DEMO_USAGE_TOTAL_CALLS, failCalls: 0,
      avgLatencyMs: DEMO_USAGE_AVG_LATENCY_MS, lastUsedAt: now, lastOutcome: "ok",
      bestScenarios: [modality === "video" ? "text2video" : modality === "audio" ? "tts_speech" : "text2image"],
      avoidScenarios: [], learnedNoteZh: `实测 ${DEMO_USAGE_TOTAL_CALLS}/${DEMO_USAGE_TOTAL_CALLS} 成功，平均 2.4s，擅长主力生成任务`,
    },
  ];
  return { catalog, profiles, usage, updatedAt: now };
}

async function pluginModelRest(
  path: string,
  init: { method?: "GET" | "POST" | "DELETE"; body?: unknown } = {},
): Promise<unknown> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("还没连上服务器");
  const token = getActiveToken() ?? undefined;
  return restRequest<unknown>(server, path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    token,
    timeoutMs: PLUGIN_MODEL_API_TIMEOUT_MS,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

export async function getPluginModels(pluginId: string): Promise<PluginModelsApiResponse> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const existing = mockStoreByPlugin.get(pluginId);
    return {
      pluginId, catalog: existing?.catalog ?? null, profiles: existing?.profiles ?? [],
      usage: existing?.usage ?? [], stale: !existing?.catalog, refreshing: false,
    };
  }
  const raw = await pluginModelRest(`/v1/assistant/plugins/${encodeURIComponent(pluginId)}/models`, { method: "GET" });
  return normalizePluginModelsApiResponse(pluginId, raw);
}

export async function fetchPluginModels(
  pluginId: string,
  draft?: PluginModelFetchDraftRequest,
): Promise<PluginModelsApiResponse> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const provider = typeof draft?.values?.provider === "string" && draft.values.provider.trim()
      ? draft.values.provider.trim() : "openai_compat";
    const built = buildDemoState(pluginId, provider);
    mockStoreByPlugin.set(pluginId, built);
    return {
      pluginId, catalog: built.catalog, profiles: built.profiles,
      usage: built.usage, stale: false, refreshing: false,
    };
  }
  const raw = await pluginModelRest(`/v1/assistant/plugins/${encodeURIComponent(pluginId)}/models`, {
    method: "POST", body: draft ?? {},
  });
  return normalizePluginModelsApiResponse(pluginId, raw);
}

export async function getPluginLearning(pluginId: string): Promise<PluginLearningApiResponse> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const existing = mockStoreByPlugin.get(pluginId);
    return {
      pluginId, profiles: existing?.profiles ?? [], usage: existing?.usage ?? [],
      updatedAt: existing?.updatedAt ?? 0, memoryTopicKey: pluginCapabilityMemoryTopicKey(pluginId),
    };
  }
  const raw = await pluginModelRest(`/v1/assistant/plugins/${encodeURIComponent(pluginId)}/learning`, { method: "GET" });
  return normalizePluginLearningApiResponse(pluginId, raw);
}

export async function resetPluginLearning(pluginId: string): Promise<PluginLearningApiResponse> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const prev = mockStoreByPlugin.get(pluginId);
    const now = Date.now();
    const next: MockPluginModelState = { catalog: prev?.catalog ?? null, profiles: prev?.profiles ?? [], usage: [], updatedAt: now };
    mockStoreByPlugin.set(pluginId, next);
    return {
      pluginId, profiles: next.profiles, usage: [],
      updatedAt: now, memoryTopicKey: pluginCapabilityMemoryTopicKey(pluginId),
    };
  }
  const raw = await pluginModelRest(`/v1/assistant/plugins/${encodeURIComponent(pluginId)}/learning`, { method: "DELETE" });
  return normalizePluginLearningApiResponse(pluginId, raw);
}
