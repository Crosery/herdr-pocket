/**
 * The assistant's models, keys, voice and prompts as phones change them: the
 * relay keeps one copy and every phone edits that same copy. Loaded over REST
 * while a screen shows it; an `assistant_config` frame (another phone changed
 * something) refetches what is in view and marks the rest stale.
 *
 * Keys only go out: a key typed here is sent once and never kept, logged or
 * shown again; the relay only says whether one is set and its last characters.
 * In demo mode a local stand-in answers (mockConfig.ts).
 */
import { useCallback } from "react";
import { useFocusEffect } from "expo-router";
import { create } from "zustand";
import {
  sanitizeUserLifecycleState,
  voiceCatalogFor,
  type AssistantConfigChange,
  type AssistantConfigView,
  type AssistantMemoryCreateInput,
  type AssistantMemoryEdge,
  type AssistantMemoryEdgeInput,
  type AssistantMemoryListResponse,
  type AssistantMemoryMeshStats,
  type AssistantMemoryNode,
  type AssistantMemoryPatchInput,
  type AssistantMemorySearchResponse,
  type AssistantMemoryTemporalKind,
  type AssistantMemoryTier,
  type AssistantOnboardingApplyRequest,
  type AssistantOnboardingPatch,
  type KeyView,
  type ModelProtocol,
  type ModelRef,
  type ModelTestResult,
  type PromptId,
  type PromptView,
  type ProviderPatch,
  type ProviderView,
  type ServerFrame,
  type UserLifecycleState,
  type VoiceCatalogResponse,
  type VoiceProviderId,
} from "@herdr-pocket/protocol";
import {
  ACP_CLIENT_EMPTY_RETRY_MS,
  ACP_CLIENT_FASTSCAN_SWR_FRESH_MS,
  ACP_CLIENT_SWR_FRESH_MS,
  createMobileAcpCatalogClient,
} from "./acpCatalogClient";
import { MEMORY_DEFAULT_FETCH_LIMIT, MEMORY_SEARCH_DEFAULT_LIMIT } from "./memoryMeshHelpers";
import { useLive, useSettings } from "./store";
import { loadToken } from "./auth";
import { markLocalAssistantOnboardingDismissed } from "./mobileAssistantOnboarding";
import { applyMobileOnboardingPresets } from "./assistant";
import { syncAssistantWorkspace } from "./assistantWorkspace";
import { isMockServer } from "./mockFlag";
const loadMockConfig = () => import("./mockConfig").then((m) => m.mockConfig);

/** One model's last test: running, or what came back. Kept while the app runs. */
export type ModelTest = { running: true } | (ModelTestResult & { running?: false; at: number });

interface ConfigStore {
  config: AssistantConfigView | null;
  configError: string | null;
  /** Another phone changed it while no screen showed it: load again before showing it. */
  configStale: boolean;
  prompts: PromptView[] | null;
  promptsError: string | null;
  promptsStale: boolean;
  /** Cloud SQLite associative mesh memories, edges, and Rust engine telemetry. */
  memories: AssistantMemoryNode[] | null;
  memoryEdges: AssistantMemoryEdge[];
  memoryStats: AssistantMemoryMeshStats | null;
  memoriesError: string | null;
  memoriesStale: boolean;
  /** By `provider:model`. */
  tests: Record<string, ModelTest>;
  /** Monotonic counter bumped on server/device switch so mounted screens immediately reset scoped search/selection state. */
  scopeEpoch: number;
  /** A short line for the screen in view: a save went through, or another phone changed something. */
  flash: string | null;
}

const EMPTY: ConfigStore = {
  config: null, configError: null, configStale: false,
  prompts: null, promptsError: null, promptsStale: false,
  memories: null, memoryEdges: [], memoryStats: null, memoriesError: null, memoriesStale: false,
  tests: {}, scopeEpoch: 0, flash: null,
};

export const useAssistantConfig = create<ConfigStore>()(() => ({ ...EMPTY }));

/** What the person sees when their change crossed another phone's. */
export const CONFLICT_TEXT = "另一台手机刚改过，已刷新，再改一次";
const OLD_RELAY = "服务器还不支持在手机上改这些，更新服务器后就能用";

export const PROTOCOL_LABEL: Record<ModelProtocol, string> = {
  openai: "OpenAI 兼容",
  "openai-responses": "Responses / Codex",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  ollama: "Ollama 本地",
};
export const VOICE_LABEL: Record<VoiceProviderId, string> = { "moss-live": "MOSS-Live", "openai-realtime": "OpenAI Realtime 兼容" };

export const modelKey = (m: ModelRef) => `${m.provider}:${m.model}`;
export const providerName = (p: Pick<ProviderView, "id" | "label"> | undefined, id = p?.id ?? "") => p?.label || id;

/** "已设置 ··a1b2 · 服务器上的" / "未设置". */
export function keyLine(k: KeyView): string {
  if (!k.set) return "未设置";
  return `已设置${k.hint ? ` ··${k.hint}` : ""}${k.from === "phone" ? " · App 里设的" : k.from === "server" ? " · 服务器上的" : ""}`;
}

/** "首字 1.8 秒 · 全部 2.4 秒". */
export function speedLine(r: Pick<ModelTestResult, "firstMs" | "totalMs">): string {
  const sec = (ms: number) => `${(ms / 1000).toFixed(1)} 秒`;
  const parts = [r.firstMs != null ? `首字 ${sec(r.firstMs)}` : null, r.totalMs != null ? `全部 ${sec(r.totalMs)}` : null].filter(Boolean);
  return parts.join(" · ");
}

/** "1,234 字": how long a prompt is. */
export const chars = (n: number) => `${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} 字`;

/** A refused request, with the relay's message and its HTTP status (0: never reached it). */
export class ConfigRequestError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const hasChinese = (s: string) => /[㐀-鿿]/.test(s);

/** The relay's own words when it gave some; a plain sentence for the ones it leaves in English. */
function plainMessage(status: number, message: string | undefined): string {
  if (message && hasChinese(message)) return message;
  if (status === 404) return OLD_RELAY;
  if (status === 409) return CONFLICT_TEXT;
  if (status === 401) return "这台手机的授权失效了，重新配对后再试";
  if (status === 403) return "这台手机不能改这个";
  if (status === 413) return "内容太长了，删掉一些再存";
  if (status >= 500) return `服务器出错了（${status}），过一会儿再试`;
  return `服务器没接受这个改动（${status}）`;
}

async function request<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const server = useSettings.getState().server;
  if (!server) throw new ConfigRequestError("还没连上服务器", 0);
  const token = await loadToken();
  const timeoutMs = init.timeoutMs ?? 15_000;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${server}${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      signal: abort.signal,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    throw new ConfigRequestError(abort.signal.aborted ? `等了 ${Math.round(timeoutMs / 1000)} 秒，服务器没有回话` : "连不上服务器，检查一下网络", 0);
  } finally {
    clearTimeout(timer);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } } & T;
  if (!res.ok) throw new ConfigRequestError(plainMessage(res.status, body.error?.message), res.status, body.error?.code);
  return body;
}

/** Turns what the demo throws (an Error with a status) into the same error the relay gives. */
function asRequestError(e: unknown): ConfigRequestError {
  if (e instanceof ConfigRequestError) return e;
  const x = e as { message?: string; status?: number; code?: string };
  return new ConfigRequestError(x.message ?? "出错了", x.status ?? 0, x.code);
}

const isConflict = (e: ConfigRequestError) => e.status === 409 || e.code === "conflict";
const demo = () => isMockServer(useSettings.getState().server);

/** Bumped when the server changes, so an answer from the old one is dropped. */
let generation = 0;
/** Monotonic sequence guarding same-rev out-of-order GET/POST responses from regressing fresher bridge liveState. */
let configLoadSeq = 0;
let lastAppliedConfigSeq = 0;

useSettings.subscribe((s, prev) => {
  if (s.server === prev.server && s.deviceId === prev.deviceId) return;
  generation++;
  lastAppliedConfigSeq = 0;
  useAssistantConfig.setState({ ...EMPTY, scopeEpoch: generation });
  clearAcpDiscoveryCache();
  if (isMockServer(s.server)) void loadMockConfig().then((mc) => mc.restart());
});

// ---- Config ----

export async function loadConfig(): Promise<void> {
  if (!useSettings.getState().server) return;
  const gen = generation;
  const mySeq = ++configLoadSeq;
  try {
    const config = demo() ? await (await loadMockConfig()).view() : await request<AssistantConfigView>("/v1/assistant/config");
    if (gen !== generation) return;
    const current = useAssistantConfig.getState().config;
    if (current && config.rev < current.rev) return;
    if (current && config.rev === current.rev && mySeq < lastAppliedConfigSeq) return;
    lastAppliedConfigSeq = Math.max(lastAppliedConfigSeq, mySeq);
    useAssistantConfig.setState({ config, configError: null, configStale: false });
  } catch (e) {
    if (gen === generation && mySeq >= lastAppliedConfigSeq) {
      useAssistantConfig.setState({ configError: asRequestError(e).message, configStale: false });
    }
  }
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Sends one change with the `rev` this phone last saw. Changes go one after
 * another, so quick taps never race each other into a conflict. When another
 * phone got there first, the new settings are loaded and CONFLICT_TEXT thrown.
 */
export function changeConfig(change: Omit<AssistantConfigChange, "rev">): Promise<AssistantConfigView> {
  const owner = generation;
  const run = queue.catch(() => undefined).then(() => sendChange(change, owner));
  queue = run;
  return run;
}

async function sendChange(change: Omit<AssistantConfigChange, "rev">, gen: number): Promise<AssistantConfigView> {
  if (gen === generation && !useAssistantConfig.getState().config) await loadConfig();
  if (gen !== generation) throw new ConfigRequestError("连接已切换，请重新打开助理设置", 0);
  const s = useAssistantConfig.getState();
  if (!s.config) throw new ConfigRequestError(s.configError ?? "还没读到小羊的设置", 0);
  const body: AssistantConfigChange = { ...change, rev: s.config.rev };
  const mySeq = ++configLoadSeq;
  try {
    const config = demo() ? await (await loadMockConfig()).change(body) : await request<AssistantConfigView>("/v1/assistant/config", { body });
    if (gen === generation) {
      lastAppliedConfigSeq = Math.max(lastAppliedConfigSeq, mySeq);
      useAssistantConfig.setState({ config, configError: null, configStale: false });
    }
    return config;
  } catch (e) {
    const err = asRequestError(e);
    if (isConflict(err)) {
      await loadConfig();
      throw new ConfigRequestError(CONFLICT_TEXT, 409, "conflict");
    }
    throw err;
  }
}

/** Tests a saved model and keeps the result for the list. */
export async function testModel(m: ModelRef): Promise<ModelTestResult> {
  const key = modelKey(m);
  const gen = generation;
  useAssistantConfig.setState((s) => ({ tests: { ...s.tests, [key]: { running: true } } }));
  const r = await runTest({ provider: m.provider, model: m.model });
  if (gen === generation) useAssistantConfig.setState((s) => ({ tests: { ...s.tests, [key]: { ...r, running: false, at: Date.now() } } }));
  return r;
}

/** Tests a provider as it would be saved (its key, if not typed, stays the current one). Nothing is kept. */
export function testDraft(provider: ProviderPatch, model: string): Promise<ModelTestResult> {
  return runTest({ provider, model });
}

async function runTest(body: { provider: string | ProviderPatch; model: string }): Promise<ModelTestResult> {
  try {
    // A slow model can take a while to say anything; the relay gives up on its own too.
    return demo() ? await (await loadMockConfig()).test(body) : await request<ModelTestResult>("/v1/assistant/config/test", { body, timeoutMs: 60_000 });
  } catch (e) {
    return { ok: false, error: asRequestError(e).message };
  }
}

/** The model names a provider lists (saved provider id or unsaved draft ProviderPatch); empty when it lists none. */
export async function listProviderModels(provider: string | ProviderPatch): Promise<string[]> {
  try {
    if (demo()) return await (await loadMockConfig()).models(provider);
    const r =
      typeof provider === "string"
        ? await request<{ models?: string[] }>(`/v1/assistant/config/models?provider=${encodeURIComponent(provider)}`, { timeoutMs: 20_000 })
        : await request<{ models?: string[] }>("/v1/assistant/config/models", { body: { provider }, timeoutMs: 20_000 });
    return Array.isArray(r.models) ? r.models : [];
  } catch (e) {
    throw asRequestError(e);
  }
}

/** Curated voices offered for a voice service; falls back to the built-in catalog on older relays. */
export async function loadVoices(provider: VoiceProviderId): Promise<VoiceCatalogResponse> {
  try {
    if (demo()) return await (await loadMockConfig()).voices(provider);
    return await request<VoiceCatalogResponse>(`/v1/assistant/config/voices?provider=${encodeURIComponent(provider)}`, { timeoutMs: 8_000 });
  } catch {
    return voiceCatalogFor(provider);
  }
}

export { ACP_CLIENT_EMPTY_RETRY_MS, ACP_CLIENT_FASTSCAN_SWR_FRESH_MS, ACP_CLIENT_SWR_FRESH_MS };

const mobileAcpCatalog = createMobileAcpCatalogClient({
  getServer: () => useSettings.getState().server,
  getScopeKey: () => `${useSettings.getState().server ?? ""}::${useSettings.getState().deviceId ?? ""}::${generation}`,
  isDemo: () => demo(),
  mockHarnesses: async (deviceId) => (await loadMockConfig()).acpHarnesses(deviceId),
  mockModels: async (harness, deviceId) => (await loadMockConfig()).acpModels(harness, deviceId),
  requestApi: (path, opts) => request(path, opts),
});

export const {
  subscribeAcpCatalogCache,
  getAcpCatalogClearGen,
  getCachedAcpHarnesses,
  getCachedAcpModelsMap,
  getAcpModelsRetryAfterMs,
  clearAcpDiscoveryCache,
  fetchAcpHarnesses,
  fetchAcpModels,
} = mobileAcpCatalog;

export async function patchOnboardingLifecycle(
  patch: AssistantOnboardingPatch,
): Promise<UserLifecycleState | null> {
  const server = useSettings.getState().server;
  if (!server) return null;
  if (demo()) {
    const lc = (await loadMockConfig()).patchOnboardingLifecycle(patch);
    useLive.setState({ lifecycle: lc, lifecycleServerSynced: true, lifecycleLegacyFallback: false });
    return lc;
  }
  if (patch.status === "completed" || patch.status === "skipped") {
    markLocalAssistantOnboardingDismissed(server, patch.status);
  }
  if (useLive.getState().lifecycleLegacyFallback) {
    return null;
  }
  try {
    const r = await request<{ lifecycle?: UserLifecycleState }>("/v1/lifecycle/onboarding", {
      method: "PATCH",
      body: patch,
    });
    if (r?.lifecycle) {
      const clean = sanitizeUserLifecycleState(r.lifecycle);
      useLive.setState({ lifecycle: clean, lifecycleServerSynced: true, lifecycleLegacyFallback: false });
      return clean;
    }
    return null;
  } catch (e) {
    const err = asRequestError(e);
    if (err.status === 404 || err.status === 400) {
      useLive.setState({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
      if (patch.status === "completed" || patch.status === "skipped") {
        markLocalAssistantOnboardingDismissed(server, patch.status);
      }
      return null;
    }
    throw err;
  }
}

export async function applyAssistantOnboarding(
  payload: AssistantOnboardingApplyRequest,
): Promise<{
  config: AssistantConfigView | null;
  lifecycle?: UserLifecycleState;
  seededTasks: number;
  existingPresets: string[];
}> {
  const gen = generation;
  const server = useSettings.getState().server;
  const applyAppearanceLocally = () => {
    useSettings.getState().set({
      ...(typeof payload.liveAvatarDiyEnabled === "boolean"
        ? { liveAvatarDiyEnabled: payload.liveAvatarDiyEnabled }
        : {}),
      ...(payload.liveAvatarRig !== undefined ? { liveAvatarRig: payload.liveAvatarRig } : {}),
      ...(payload.avatarId ? { companionId: payload.avatarId } : {}),
      ...(payload.name ? { assistantCustomName: payload.name } : {}),
    });
  };
  if (demo()) {
    const res = await (await loadMockConfig()).applyOnboarding(payload);
    const localSeed =
      Array.isArray(payload.presets) && payload.presets.length > 0
        ? await applyMobileOnboardingPresets(payload.presets)
        : { seededTasks: 0, existingPresets: [] };
    if (gen === generation) {
      useAssistantConfig.setState({ config: res.config, configError: null, configStale: false });
      useLive.setState({ lifecycle: res.lifecycle, lifecycleServerSynced: true, lifecycleLegacyFallback: false });
      applyAppearanceLocally();
    }
    return {
      ...res,
      seededTasks: localSeed.seededTasks,
      existingPresets: localSeed.existingPresets,
    };
  }
  if (useLive.getState().lifecycleLegacyFallback) {
    markLocalAssistantOnboardingDismissed(server, "completed");
    applyAppearanceLocally();
    const localSeed =
      Array.isArray(payload.presets) && payload.presets.length > 0
        ? await applyMobileOnboardingPresets(payload.presets).catch(() => ({ seededTasks: 0, existingPresets: [] }))
        : { seededTasks: 0, existingPresets: [] };
    return {
      config: useAssistantConfig.getState().config,
      seededTasks: localSeed.seededTasks,
      existingPresets: localSeed.existingPresets,
    };
  }
  try {
    const res = await request<{
      config: AssistantConfigView;
      lifecycle?: UserLifecycleState;
      seededTasks: number;
      existingPresets: string[];
    }>("/v1/assistant/onboarding/apply", { body: payload, timeoutMs: 20_000 });
    if (gen === generation) {
      useAssistantConfig.setState({ config: res.config, configError: null, configStale: false });
      if (res.lifecycle) {
        useLive.setState({
          lifecycle: sanitizeUserLifecycleState(res.lifecycle),
          lifecycleServerSynced: true,
          lifecycleLegacyFallback: false,
        });
      }
      applyAppearanceLocally();
      markLocalAssistantOnboardingDismissed(server, "completed");
      if (Array.isArray(payload.presets) && payload.presets.length > 0) {
        void syncAssistantWorkspace();
      }
    }
    return res;
  } catch (e) {
    const err = asRequestError(e);
    if (err.status === 404 || err.status === 400) {
      markLocalAssistantOnboardingDismissed(server, "completed");
      applyAppearanceLocally();
      useLive.setState({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
      const localSeed =
        Array.isArray(payload.presets) && payload.presets.length > 0
          ? await applyMobileOnboardingPresets(payload.presets).catch(() => ({ seededTasks: 0, existingPresets: [] }))
          : { seededTasks: 0, existingPresets: [] };
      return {
        config: useAssistantConfig.getState().config,
        seededTasks: localSeed.seededTasks,
        existingPresets: localSeed.existingPresets,
      };
    }
    throw err;
  }
}

// ---- Prompts ----

// A delayed GET must not roll back an acknowledged edit in either editor.
let promptVersion = 0;
export async function loadPrompts(): Promise<void> {
  if (!useSettings.getState().server) return;
  const gen = generation, version = promptVersion;
  try {
    const prompts = demo() ? await (await loadMockConfig()).prompts() : (await request<{ prompts: PromptView[] }>("/v1/assistant/prompts")).prompts;
    if (gen === generation && version === promptVersion) useAssistantConfig.setState({ prompts, promptsError: null, promptsStale: false });
  } catch (e) {
    if (gen === generation && version === promptVersion) useAssistantConfig.setState({ promptsError: asRequestError(e).message, promptsStale: false });
  }
}

export const savePrompt = (id: PromptId, text: string) => writePrompt(id, text);
export const resetPrompt = (id: PromptId) => writePrompt(id, null);

async function writePrompt(id: PromptId, text: string | null): Promise<PromptView> {
  const gen = generation;
  try {
    const body = text === null ? { reset: true } : { text };
    const v = demo() ? await (await loadMockConfig()).savePrompt(id, text) :
      await request<PromptView>(`/v1/assistant/prompts/${encodeURIComponent(id)}`, { body });
    if (gen !== generation) throw new ConfigRequestError("连接已切换，请重新打开助理设置", 0);
    promptVersion++;
    useAssistantConfig.setState(s => ({
      prompts: s.prompts ? s.prompts.map(x => x.id === v.id ? v : x) : [v],
      promptsError: null,
    }));
    return v;
  } catch (e) {
    throw asRequestError(e);
  }
}

// ---- Cloud Associative Mesh Memories ----

export interface LoadMemoriesOptions {
  q?: string;
  tier?: AssistantMemoryTier;
  category?: string;
  kind?: AssistantMemoryTemporalKind;
  limit?: number;
}

function buildMemoriesQuery(opts?: LoadMemoriesOptions): string {
  const params = new URLSearchParams();
  if (opts?.q?.trim()) params.set("q", opts.q.trim());
  if (opts?.tier) params.set("tier", opts.tier);
  if (opts?.category?.trim()) params.set("category", opts.category.trim());
  if (opts?.kind) params.set("kind", opts.kind);
  params.set("limit", String(opts?.limit ?? MEMORY_DEFAULT_FETCH_LIMIT));
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function mergeEdges(existing: readonly AssistantMemoryEdge[], incoming: readonly AssistantMemoryEdge[]): AssistantMemoryEdge[] {
  if (incoming.length === 0) return existing.slice();
  const byId = new Map<string, AssistantMemoryEdge>();
  for (const e of existing) byId.set(e.id, e);
  for (const e of incoming) byId.set(e.id, e);
  return [...byId.values()];
}

export async function loadMemories(opts?: LoadMemoriesOptions): Promise<AssistantMemoryListResponse | null> {
  if (!useSettings.getState().server) return null;
  const gen = generation;
  try {
    const res = demo()
      ? await (await loadMockConfig()).memories({ limit: MEMORY_DEFAULT_FETCH_LIMIT, ...opts })
      : await request<AssistantMemoryListResponse>(`/v1/assistant/memories${buildMemoriesQuery(opts)}`);
    if (gen === generation) {
      useAssistantConfig.setState({
        memories: Array.isArray(res.nodes) ? res.nodes : [],
        memoryEdges: Array.isArray(res.edges) ? res.edges : [],
        memoryStats: res.stats ?? null,
        memoriesError: null,
        memoriesStale: false,
      });
    }
    return res;
  } catch (e) {
    if (gen === generation) {
      useAssistantConfig.setState({ memoriesError: asRequestError(e).message, memoriesStale: false });
    }
    return null;
  }
}

export async function searchMemories(
  query: string,
  opts?: { limit?: number; includeDormant?: boolean; includeDisputed?: boolean },
): Promise<AssistantMemorySearchResponse> {
  const trimmed = query.trim();
  const gen = generation;
  try {
    const res = demo()
      ? await (await loadMockConfig()).searchMemories(trimmed, { limit: MEMORY_SEARCH_DEFAULT_LIMIT, ...opts })
      : await request<AssistantMemorySearchResponse>("/v1/assistant/memories/search", {
          body: {
            query: trimmed,
            limit: opts?.limit ?? MEMORY_SEARCH_DEFAULT_LIMIT,
            ...(opts?.includeDormant !== undefined ? { includeDormant: opts.includeDormant } : {}),
            ...(opts?.includeDisputed !== undefined ? { includeDisputed: opts.includeDisputed } : {}),
          },
        });
    if (gen !== generation) throw new ConfigRequestError("账号或服务器已切换", 0, "stale_scope");
    if (res.stats) {
      useAssistantConfig.setState((s) => ({
        memoryStats: res.stats,
        memoryEdges: Array.isArray(res.edges) && res.edges.length > 0 ? mergeEdges(s.memoryEdges, res.edges) : s.memoryEdges,
      }));
    }
    return res;
  } catch (e) {
    throw asRequestError(e);
  }
}

export async function createMemory(
  input: AssistantMemoryCreateInput,
): Promise<{ node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats }> {
  const gen = generation;
  try {
    const res = demo()
      ? await (await loadMockConfig()).createMemory(input)
      : await request<{ node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats }>(
          "/v1/assistant/memories",
          { body: input },
        );
    if (gen === generation) {
      useAssistantConfig.setState((s) => {
        const list = s.memories ? [res.node, ...s.memories.filter((n) => n.id !== res.node.id)] : [res.node];
        return {
          memories: list,
          memoryEdges: mergeEdges(s.memoryEdges, res.edges ?? []),
          memoryStats: res.stats ?? s.memoryStats,
          memoriesError: null,
          memoriesStale: false,
        };
      });
    }
    return res;
  } catch (e) {
    throw asRequestError(e);
  }
}

export async function updateMemory(
  id: string,
  patch: AssistantMemoryPatchInput,
): Promise<{ node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats }> {
  const gen = generation;
  try {
    const res = demo()
      ? await (await loadMockConfig()).updateMemory(id, patch)
      : await request<{ node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats }>(
          `/v1/assistant/memories/${encodeURIComponent(id)}`,
          { method: "PATCH", body: patch },
        );
    if (gen === generation) {
      useAssistantConfig.setState((s) => {
        const list = s.memories ? s.memories.map((n) => (n.id === res.node.id ? res.node : n)) : [res.node];
        return {
          memories: list,
          memoryEdges: mergeEdges(s.memoryEdges, res.edges ?? []),
          memoryStats: res.stats ?? s.memoryStats,
          memoriesError: null,
          memoriesStale: false,
        };
      });
    }
    return res;
  } catch (e) {
    throw asRequestError(e);
  }
}

export async function deleteMemory(id: string): Promise<{ ok: true; removedId: string; stats: AssistantMemoryMeshStats }> {
  const gen = generation;
  try {
    const res = demo()
      ? await (await loadMockConfig()).deleteMemory(id)
      : await request<{ ok: true; removedId: string; stats: AssistantMemoryMeshStats }>(
          `/v1/assistant/memories/${encodeURIComponent(id)}`,
          { method: "DELETE" },
        );
    if (gen === generation) {
      useAssistantConfig.setState((s) => ({
        memories: s.memories ? s.memories.filter((n) => n.id !== id) : s.memories,
        memoryEdges: s.memoryEdges.filter((e) => e.sourceId !== id && e.targetId !== id),
        memoryStats: res.stats ?? s.memoryStats,
        memoriesError: null,
        memoriesStale: false,
      }));
    }
    return res;
  } catch (e) {
    throw asRequestError(e);
  }
}

export async function createMemoryEdge(
  input: AssistantMemoryEdgeInput,
): Promise<{ edge: AssistantMemoryEdge; stats: AssistantMemoryMeshStats }> {
  const gen = generation;
  try {
    const res = demo()
      ? await (await loadMockConfig()).createMemoryEdge(input)
      : await request<{ edge: AssistantMemoryEdge; stats: AssistantMemoryMeshStats }>(
          "/v1/assistant/memories/edges",
          { body: input },
        );
    if (gen === generation) {
      useAssistantConfig.setState((s) => ({
        memoryEdges: mergeEdges(s.memoryEdges, [res.edge]),
        memoryStats: res.stats ?? s.memoryStats,
      }));
      // Contradiction edges can mark non-owner/unpinned nodes disputed on the server; refresh smoothly.
      if (res.edge.relation === "contradict") {
        void loadMemories();
      }
    }
    return res;
  } catch (e) {
    throw asRequestError(e);
  }
}

export async function deleteMemoryEdge(id: string): Promise<{ ok: true; removedId: string; stats: AssistantMemoryMeshStats }> {
  const gen = generation;
  try {
    const res = demo()
      ? await (await loadMockConfig()).deleteMemoryEdge(id)
      : await request<{ ok: true; removedId: string; stats: AssistantMemoryMeshStats }>(
          `/v1/assistant/memories/edges/${encodeURIComponent(id)}`,
          { method: "DELETE" },
        );
    if (gen === generation) {
      useAssistantConfig.setState((s) => ({
        memoryEdges: s.memoryEdges.filter((e) => e.id !== id),
        memoryStats: res.stats ?? s.memoryStats,
      }));
    }
    return res;
  } catch (e) {
    throw asRequestError(e);
  }
}

// ---- Live updates ----

export function flash(message: string | null): void {
  useAssistantConfig.setState({ flash: message });
}

/** How many screens showing each part are in view. */
const watching = { config: 0, prompts: 0, memories: 0 };

/** Who made a change, as a person reads it; null when it was this phone. */
function changedBy(by: string | undefined): string | null {
  const live = useLive.getState();
  if (by && (by === live.self?.id || by === live.self?.name)) return null;
  const d = by ? live.devices[by] : undefined;
  if (d) return `「${d.name}」`;
  // Device ids are 12 hex characters: not a name to show.
  return by && !/^[0-9a-f]{12}$/i.test(by) ? `「${by}」` : "另一台手机";
}

/** `assistant_config` frame: another phone or social bridge changed the configuration or live bridge state. */
export function onAssistantConfigFrame(f: Extract<ServerFrame, { type: "assistant_config" }>): void {
  const who = changedBy(f.by);
  if (f.what === "config") {
    const have = useAssistantConfig.getState().config;
    const isBridgeStateEvent = Boolean(f.by?.endsWith("-bridge"));
    // Bridge liveState transitions (connecting -> connected / needs_pairing) broadcast at the same rev
    // and must still refresh; regular client edits at rev <= have.rev are already reflected.
    if (have && (isBridgeStateEvent ? f.rev < have.rev : f.rev <= have.rev)) return;
    if (isBridgeStateEvent) {
      // Fire a single immediate fetch when connected instead of also flipping configStale
      // (which would trigger mounted screen effects to issue a duplicate second GET).
      if (useSettings.getState().server) {
        void loadConfig();
      } else {
        useAssistantConfig.setState({ configStale: true });
      }
      return;
    }
    if (watching.config > 0) void loadConfig().then(() => who && flash(`${who}刚改了小羊的设置，这里已经更新`));
    else useAssistantConfig.setState({ configStale: true });
    return;
  }
  if (watching.prompts > 0) void loadPrompts().then(() => who && flash(`${who}刚改了提示词，这里已经更新`));
  else useAssistantConfig.setState({ promptsStale: true });
}

/** `assistant_memories` frame: cloud memory mesh changed on relay or another client. */
export function onAssistantMemoriesFrame(f: Extract<ServerFrame, { type: "assistant_memories" }>): void {
  const have = useAssistantConfig.getState().memoryStats;
  if (have && f.revision <= have.revision) return;
  const who = changedBy(f.by);
  if (watching.memories > 0) {
    void loadMemories().then(() => who && flash(`${who}刚更新了小羊的记忆，这里已经同步`));
  } else {
    useAssistantConfig.setState({ memoriesStale: true });
  }
  void import("./mobileUnifiedMemories").then((m) => { const c = m.getMobileUnifiedMemoryClient(); if (c.useStore.getState().serverBacked) void c.load(c.useStore.getState().assistantId); }).catch(() => undefined);
}

/** The socket came back: anything may have changed while it was down. */
export function onLinkBack(): void {
  const s = useAssistantConfig.getState();
  if (s.config) {
    if (watching.config > 0) void loadConfig();
    else useAssistantConfig.setState({ configStale: true });
  }
  if (s.prompts) {
    if (watching.prompts > 0) void loadPrompts();
    else useAssistantConfig.setState({ promptsStale: true });
  }
  if (s.memories || s.memoryStats) {
    if (watching.memories > 0) void loadMemories();
    else useAssistantConfig.setState({ memoriesStale: true });
  }
}

/** While the screen is in view: load what it shows if needed, and follow other phones' changes. */
export function useConfigWatch(kind: "config" | "prompts" | "memories"): void {
  useFocusEffect(
    useCallback(() => {
      watching[kind]++;
      const s = useAssistantConfig.getState();
      if (kind === "config") {
        if (!s.config || s.configStale || !!s.configError) void loadConfig();
      } else if (kind === "prompts") {
        if (!s.prompts || s.promptsStale || !!s.promptsError) void loadPrompts();
      } else if (!s.memories || s.memoriesStale || !!s.memoriesError) {
        void loadMemories();
      }
      return () => {
        watching[kind]--;
      };
    }, [kind]),
  );
}
