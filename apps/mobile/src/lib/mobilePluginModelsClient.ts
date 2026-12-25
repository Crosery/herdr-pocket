/**
 * Mobile REST client for Plugin Dynamic Models & Assistant Capability Learning.
 * Zero top-level native/Expo imports (`expo-secure-store`, `expo-system-ui`, etc.)
 * and zero dependency on `apps/mobile/src/lib/assistant.ts`.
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

const MOBILE_PLUGIN_MODEL_API_TIMEOUT_MS = 15_000;
const MOBILE_DEMO_USAGE_TOTAL_CALLS = 3;
const MOBILE_DEMO_USAGE_AVG_LATENCY_MS = 2100;

interface MockMobilePluginModelState {
  catalog: PluginModelCatalogSnapshot | null;
  profiles: PluginModelCapabilityProfile[];
  usage: PluginModelUsageRecord[];
  updatedAt: number;
}

const MOBILE_DEMO_MODELS: Readonly<Record<PluginModelModality, readonly { id: string; label: string }[]>> = {
  image: [
    { id: "gpt-image-1", label: "gpt-image-1" },
    { id: "imagen-3.0-generate-002", label: "Imagen 3" },
    { id: "flux-1.1-pro", label: "FLUX 1.1 Pro" },
    { id: "custom-gateway-v2", label: "custom-gateway-v2" },
  ],
  video: [
    { id: "veo-2.0-generate-001", label: "Veo 2" },
    { id: "kling-v2-master", label: "Kling v2 Master" },
  ],
  audio: [
    { id: "gpt-4o-mini-tts", label: "gpt-4o-mini-tts" },
    { id: "tts-1-hd", label: "tts-1-hd" },
    { id: "cosyvoice-v2", label: "CosyVoice v2" },
  ],
  chat: [{ id: "gpt-4o-mini", label: "gpt-4o-mini" }],
};

const mobileMockStore = new Map<string, MockMobilePluginModelState>();

function modalityForPlugin(pluginId: string): PluginModelModality {
  const meta = getOfficialAssistantPluginMeta(pluginId);
  return meta?.configFields?.find((f) => f.dynamicModels)?.dynamicModels?.modality ?? "image";
}

function buildMobileDemoState(pluginId: string, provider: string): MockMobilePluginModelState {
  const now = Date.now();
  const modality = modalityForPlugin(pluginId);
  const raw = MOBILE_DEMO_MODELS[modality] ?? MOBILE_DEMO_MODELS.image;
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
      pluginId, modelId: firstId, totalCalls: MOBILE_DEMO_USAGE_TOTAL_CALLS, okCalls: MOBILE_DEMO_USAGE_TOTAL_CALLS, failCalls: 0,
      avgLatencyMs: MOBILE_DEMO_USAGE_AVG_LATENCY_MS, lastUsedAt: now, lastOutcome: "ok",
      bestScenarios: [modality === "video" ? "text2video" : modality === "audio" ? "tts_speech" : "text2image"],
      avoidScenarios: [], learnedNoteZh: `实测 ${MOBILE_DEMO_USAGE_TOTAL_CALLS}/${MOBILE_DEMO_USAGE_TOTAL_CALLS} 成功，平均 2.1s，擅长主力生成任务`,
    },
  ];
  return { catalog, profiles, usage, updatedAt: now };
}

async function resolveMobileServerContext(): Promise<{ server: string | null; isDemo: boolean }> {
  const [{ useSettings }, { isMockServer }] = await Promise.all([import("./store"), import("./mock")]);
  const server = useSettings.getState().server ?? null;
  return { server, isDemo: !server || isMockServer(server) };
}

async function mobilePluginApi(
  server: string,
  path: string,
  init: { method?: "GET" | "POST" | "DELETE"; body?: unknown } = {},
): Promise<unknown> {
  const { loadToken } = await import("./auth");
  const token = await loadToken();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), MOBILE_PLUGIN_MODEL_API_TIMEOUT_MS);
  try {
    const res = await fetch(`${server}${path}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      signal: ctrl.signal,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      const errObj = parsed.error as { message?: string } | undefined;
      throw new Error(errObj?.message || `请求失败（HTTP ${res.status}）`);
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

export async function getMobilePluginModels(pluginId: string): Promise<PluginModelsApiResponse> {
  const { server, isDemo } = await resolveMobileServerContext();
  if (isDemo || !server) {
    const existing = mobileMockStore.get(pluginId);
    return {
      pluginId, catalog: existing?.catalog ?? null, profiles: existing?.profiles ?? [],
      usage: existing?.usage ?? [], stale: !existing?.catalog, refreshing: false,
    };
  }
  const raw = await mobilePluginApi(server, `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/models`, { method: "GET" });
  return normalizePluginModelsApiResponse(pluginId, raw);
}

export async function fetchMobilePluginModels(
  pluginId: string,
  draft?: PluginModelFetchDraftRequest,
): Promise<PluginModelsApiResponse> {
  const { server, isDemo } = await resolveMobileServerContext();
  if (isDemo || !server) {
    const provider = typeof draft?.values?.provider === "string" && draft.values.provider.trim()
      ? draft.values.provider.trim() : "openai_compat";
    const built = buildMobileDemoState(pluginId, provider);
    mobileMockStore.set(pluginId, built);
    return {
      pluginId, catalog: built.catalog, profiles: built.profiles,
      usage: built.usage, stale: false, refreshing: false,
    };
  }
  const raw = await mobilePluginApi(server, `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/models`, {
    method: "POST", body: draft ?? {},
  });
  return normalizePluginModelsApiResponse(pluginId, raw);
}

export async function resetMobilePluginLearning(pluginId: string): Promise<PluginLearningApiResponse> {
  const { server, isDemo } = await resolveMobileServerContext();
  if (isDemo || !server) {
    const prev = mobileMockStore.get(pluginId);
    const now = Date.now();
    const next: MockMobilePluginModelState = { catalog: prev?.catalog ?? null, profiles: prev?.profiles ?? [], usage: [], updatedAt: now };
    mobileMockStore.set(pluginId, next);
    return {
      pluginId, profiles: next.profiles, usage: [],
      updatedAt: now, memoryTopicKey: pluginCapabilityMemoryTopicKey(pluginId),
    };
  }
  const raw = await mobilePluginApi(server, `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/learning`, { method: "DELETE" });
  return normalizePluginLearningApiResponse(pluginId, raw);
}
