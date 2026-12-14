import type {
  AssistantConfigChange,
  AssistantConfigView,
  AssistantItem,
  AssistantPluginId,
  AssistantSettings,
  AssistantState,
  ModelTestResult,
  PromptId,
  PromptView,
  ProviderPatch,
  Reminder,
  ServerFrame,
  VoiceCatalogResponse,
} from "@herdr-pocket/protocol";
import { createStore, settingsStore } from "./store";
import { getActiveToken, restRequest } from "./relay";
import { isMockServer, mockApi } from "./mock";

export const DEFAULT_ASSISTANT_PLUGINS: Record<AssistantPluginId, boolean> = {
  herdr: true,
  uniflo: true,
  browser: false,
  workspace: false,
  webfetch: false,
  webhooks: false,
};

export function resolveAssistantPlugins(
  raw?: Partial<Record<AssistantPluginId, boolean>>,
): Record<AssistantPluginId, boolean> {
  return {
    herdr: raw?.herdr !== false,
    uniflo: raw?.uniflo !== false,
    browser: raw?.browser === true,
    workspace: raw?.workspace === true,
    webfetch: raw?.webfetch === true,
    webhooks: raw?.webhooks === true,
  };
}

function normalizeAssistantSettings(s?: AssistantSettings): AssistantSettings {
  return {
    confirm: s?.confirm ?? "never",
    plugins: resolveAssistantPlugins(s?.plugins),
    ...(s?.webhooks ? { webhooks: s.webhooks } : {}),
  };
}

export interface AssistantStoreState {
  items: AssistantItem[];
  busy: boolean;
  busyLabel: string | null;
  ready: boolean;
  voice: boolean;
  model: string | null;
  reminders: Reminder[];
  settings: AssistantSettings;
  loaded: boolean;
  error: string | null;
  unread: number;
}

export const assistantStore = createStore<AssistantStoreState>({
  items: [],
  busy: false,
  busyLabel: null,
  ready: false,
  voice: false,
  model: null,
  reminders: [],
  settings: normalizeAssistantSettings(),
  loaded: false,
  error: null,
  unread: 0,
});

export interface AssistantConfigState {
  config: AssistantConfigView | null;
  prompts: PromptView[];
  loaded: boolean;
  loading: boolean;
}

export const assistantConfigStore = createStore<AssistantConfigState>({
  config: null,
  prompts: [],
  loaded: false,
  loading: false,
});

const ASSISTANT_API_TIMEOUT_MS = 15_000;
/** Minimum cooldown between non-forced GET /v1/assistant refreshes (live updates arrive via WebSocket frames). */
export const ASSISTANT_LOAD_MIN_COOLDOWN_MS = 1_500;

let watchRefCount = 0;

export function isAssistantWatching(): boolean {
  return watchRefCount > 0;
}

export function getAssistantWatchRefCount(): number {
  return watchRefCount;
}

export function setAssistantWatching(on: boolean): void {
  if (on) {
    watchRefCount += 1;
    if (assistantStore.get().unread) {
      assistantStore.set({ unread: 0 });
    }
  } else {
    watchRefCount = Math.max(0, watchRefCount - 1);
  }
}

/**
 * Acquires a reference-counted assistant watcher lease and returns an idempotent
 * disposer so concurrent mounts or rapid toggles never drop or underflow watchers.
 */
export function acquireAssistantWatch(): () => void {
  setAssistantWatching(true);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    setAssistantWatching(false);
  };
}

function byTime(items: AssistantItem[]): AssistantItem[] {
  return items.slice().sort((a, b) => a.ts - b.ts);
}

const OPTIMISTIC_ITEM_PREFIX = "__opt_u_";
const DEFAULT_OPTIMISTIC_BUSY_LABEL = "正在思考";

let optimisticSendSeq = 0;
const pendingOptimisticIds = new Set<string>();

function isOptimisticUserItem(item: AssistantItem): boolean {
  return item.role === "user" && item.id.startsWith(OPTIMISTIC_ITEM_PREFIX);
}

function findMatchingOptimisticIndex(items: readonly AssistantItem[], canonical: AssistantItem): number {
  if (canonical.role !== "user") return -1;
  const targetText = canonical.text.trim();
  for (let i = 0; i < items.length; i += 1) {
    const candidate = items[i]!;
    if (isOptimisticUserItem(candidate) && candidate.text.trim() === targetText) {
      return i;
    }
  }
  return -1;
}

export function applyAssistantState(s: AssistantState): void {
  assistantStore.set((prev) => {
    const serverItems = byTime(s.items);
    // Preserve any still-in-flight optimistic user bubbles not yet echoed in the server snapshot.
    const survivingOptimistic = prev.items.filter((it) => {
      if (!isOptimisticUserItem(it) || !pendingOptimisticIds.has(it.id)) return false;
      return !serverItems.some((srv) => srv.role === "user" && srv.text.trim() === it.text.trim());
    });
    const merged = survivingOptimistic.length > 0 ? byTime([...serverItems, ...survivingOptimistic]) : serverItems;
    const stillBusy = s.busy || survivingOptimistic.length > 0;
    return {
      ...prev,
      items: merged,
      busy: stillBusy,
      busyLabel: stillBusy ? (prev.busyLabel ?? DEFAULT_OPTIMISTIC_BUSY_LABEL) : null,
      ready: s.ready,
      voice: s.voice,
      model: s.model ?? null,
      reminders: s.reminders,
      settings: normalizeAssistantSettings(s.settings),
      loaded: true,
      error: null,
    };
  });
}

export function upsertAssistantItem(item: AssistantItem): void {
  assistantStore.set((prev) => {
    const i = prev.items.findIndex((x) => x.id === item.id);
    if (i >= 0) {
      const next = prev.items.slice();
      const moved = next[i]!.ts !== item.ts;
      next[i] = item;
      return { ...prev, items: moved ? byTime(next) : next };
    }
    // Reconcile a canonical server user item against its pending optimistic bubble in-place.
    const optIdx = findMatchingOptimisticIndex(prev.items, item);
    if (optIdx >= 0) {
      const optId = prev.items[optIdx]!.id;
      pendingOptimisticIds.delete(optId);
      const next = prev.items.slice();
      next[optIdx] = item;
      return { ...prev, items: byTime(next).slice(-200) };
    }
    const items = [...prev.items, item].sort((a, b) => a.ts - b.ts).slice(-200);
    return {
      ...prev,
      items,
      unread: item.role === "notice" && watchRefCount === 0 ? prev.unread + 1 : prev.unread,
    };
  });
}

async function assistantApi<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("还没连上服务器");
  const token = getActiveToken() ?? undefined;
  return restRequest<T>(server, path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    token,
    timeoutMs: init.timeoutMs ?? ASSISTANT_API_TIMEOUT_MS,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

export function onAssistantFrame(f: ServerFrame): boolean {
  switch (f.type) {
    case "assistant_item":
      upsertAssistantItem(f.item);
      return true;
    case "assistant_busy":
      assistantStore.set({ busy: f.busy, busyLabel: f.label ?? null });
      return true;
    case "assistant_reset":
      void loadAssistant({ force: true });
      return true;
    case "assistant_config":
      void loadAssistantConfig();
      return true;
    default:
      return false;
  }
}

export interface LoadAssistantOptions {
  /** Bypass the short refresh cooldown and supersede any stale in-flight request. */
  force?: boolean;
  /** Optional caller AbortSignal; skips starting if already aborted and detaches waiting on abort. */
  signal?: AbortSignal;
}

interface InFlightAssistantLoad {
  server: string;
  seq: number;
  controller: AbortController;
  canceled: boolean;
  promise: Promise<void>;
}

let assistantLoadSeq = 0;
let inFlightAssistantLoad: InFlightAssistantLoad | null = null;
let lastAssistantLoadAt = 0;
let lastAssistantLoadServer: string | null = null;
let lastObservedAssistantServer = settingsStore.get().server;

function cancelInFlightAssistantLoad(): void {
  if (!inFlightAssistantLoad) return;
  inFlightAssistantLoad.canceled = true;
  inFlightAssistantLoad.controller.abort();
  inFlightAssistantLoad = null;
}

/** Aborts any in-flight GET /v1/assistant request without recording a spurious error. */
export function abortAssistantLoad(): void {
  cancelInFlightAssistantLoad();
}

settingsStore.subscribe(() => {
  const nextServer = settingsStore.get().server;
  if (nextServer !== lastObservedAssistantServer) {
    lastObservedAssistantServer = nextServer;
    if (inFlightAssistantLoad && inFlightAssistantLoad.server !== nextServer) {
      cancelInFlightAssistantLoad();
    }
    if (lastAssistantLoadServer !== nextServer) {
      lastAssistantLoadAt = 0;
      lastAssistantLoadServer = null;
    }
  }
});

function awaitWithAbortSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.finally(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

async function fetchAssistantStateAbortable(
  server: string,
  token: string | undefined,
  controller: AbortController,
  timeoutMs = ASSISTANT_API_TIMEOUT_MS,
): Promise<AssistantState> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof (timer as { unref?: () => void }).unref === "function"
  ) {
    (timer as { unref: () => void }).unref();
  }
  let res: Response;
  try {
    res = await fetch(`${server}/v1/assistant`, {
      method: "GET",
      credentials: "same-origin",
      signal: controller.signal,
      headers,
    });
  } catch (err) {
    if (controller.signal.aborted && !timedOut) {
      throw err;
    }
    throw new Error(
      `连不上 ${server.replace(/^https?:\/\//i, "")}：检查地址是否写对、服务器是否在运行；公司网络可能需要代理`,
    );
  } finally {
    clearTimeout(timer);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & AssistantState;
  if (!res.ok) {
    throw new Error(body.error?.message ?? `HTTP ${res.status}`);
  }
  return body;
}

export async function loadAssistant(opts: LoadAssistantOptions = {}): Promise<void> {
  if (opts.signal?.aborted) return;
  const server = settingsStore.get().server;
  if (!server) {
    cancelInFlightAssistantLoad();
    return;
  }
  if (isMockServer(server)) {
    applyAssistantState(mockApi.assistantState());
    return;
  }
  if (inFlightAssistantLoad && inFlightAssistantLoad.server !== server) {
    cancelInFlightAssistantLoad();
  }
  const force = opts.force === true;
  if (!force) {
    // Single-flight coalescing: share the active GET /v1/assistant request across rapid toggles.
    if (inFlightAssistantLoad && inFlightAssistantLoad.server === server) {
      return awaitWithAbortSignal(inFlightAssistantLoad.promise, opts.signal);
    }
    if (
      lastAssistantLoadServer === server &&
      lastAssistantLoadAt > 0 &&
      Date.now() - lastAssistantLoadAt < ASSISTANT_LOAD_MIN_COOLDOWN_MS
    ) {
      return;
    }
  } else if (inFlightAssistantLoad) {
    // Explicit force refresh supersedes any older in-flight load via AbortController.
    cancelInFlightAssistantLoad();
  }

  const seq = ++assistantLoadSeq;
  const controller = new AbortController();
  const entry: InFlightAssistantLoad = {
    server,
    seq,
    controller,
    canceled: false,
    promise: Promise.resolve(),
  };
  const token = getActiveToken() ?? undefined;
  entry.promise = (async () => {
    try {
      const state = await fetchAssistantStateAbortable(server, token, controller, ASSISTANT_API_TIMEOUT_MS);
      if (entry.canceled || seq !== assistantLoadSeq || settingsStore.get().server !== server) return;
      applyAssistantState(state);
      lastAssistantLoadAt = Date.now();
      lastAssistantLoadServer = server;
    } catch (e) {
      if (entry.canceled || seq !== assistantLoadSeq || settingsStore.get().server !== server) return;
      assistantStore.set({ loaded: true, error: (e as Error).message });
      lastAssistantLoadAt = Date.now();
      lastAssistantLoadServer = server;
    } finally {
      if (inFlightAssistantLoad?.seq === seq) {
        inFlightAssistantLoad = null;
      }
    }
  })();
  inFlightAssistantLoad = entry;
  return awaitWithAbortSignal(entry.promise, opts.signal);
}

export async function sendToAssistant(text: string): Promise<void> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    upsertAssistantItem(mockApi.say(text));
    applyAssistantState(mockApi.assistantState());
    return;
  }
  const cleanText = text.slice(0, 4000);
  const optId = `${OPTIMISTIC_ITEM_PREFIX}${Date.now().toString(36)}_${++optimisticSendSeq}`;
  const optimisticItem: AssistantItem = {
    id: optId,
    ts: Date.now(),
    role: "user",
    text: cleanText,
    via: "text",
  };
  pendingOptimisticIds.add(optId);
  assistantStore.set((prev) => ({
    ...prev,
    items: [...prev.items, optimisticItem].sort((a, b) => a.ts - b.ts).slice(-200),
    busy: true,
    busyLabel: prev.busyLabel || DEFAULT_OPTIMISTIC_BUSY_LABEL,
  }));
  try {
    const r = await assistantApi<{ item: AssistantItem }>("/v1/assistant/messages", { body: { text } });
    pendingOptimisticIds.delete(optId);
    assistantStore.set((prev) => {
      const hasCanonical = prev.items.some((x) => x.id === r.item.id);
      const filtered = prev.items.filter((x) => x.id !== optId);
      const next = hasCanonical
        ? filtered.map((x) => (x.id === r.item.id ? r.item : x))
        : [...filtered, r.item];
      return { ...prev, items: byTime(next).slice(-200) };
    });
  } catch (err) {
    pendingOptimisticIds.delete(optId);
    assistantStore.set((prev) => ({
      ...prev,
      items: prev.items.filter((x) => x.id !== optId),
      busy: pendingOptimisticIds.size > 0 ? prev.busy : false,
      busyLabel: pendingOptimisticIds.size > 0 ? prev.busyLabel : null,
    }));
    throw err;
  }
}

export async function decideAssistantAction(id: string, decision: "confirm" | "cancel"): Promise<void> {
  const r = await assistantApi<{ item: AssistantItem }>(`/v1/assistant/actions/${encodeURIComponent(id)}`, {
    body: { decision },
  });
  upsertAssistantItem(r.item);
}

export async function clearAssistantThread(): Promise<void> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    mockApi.clearAssistant();
    assistantStore.set({ items: [] });
    return;
  }
  await assistantApi("/v1/assistant/thread", { method: "DELETE" });
  assistantStore.set({ items: [] });
}

export async function deleteAssistantReminder(id: string): Promise<void> {
  await assistantApi(`/v1/assistant/reminders/${encodeURIComponent(id)}`, { method: "DELETE" });
  assistantStore.set((prev) => ({ ...prev, reminders: prev.reminders.filter((r) => r.id !== id) }));
}

export async function loadAssistantConfig(): Promise<void> {
  const server = settingsStore.get().server;
  if (!server) return;
  assistantConfigStore.set({ loading: true });
  try {
    if (isMockServer(server)) {
      assistantConfigStore.set({
        config: mockApi.configView(),
        prompts: mockApi.prompts(),
        loaded: true,
        loading: false,
      });
      return;
    }
    const [config, promptsRes] = await Promise.all([
      assistantApi<AssistantConfigView>("/v1/assistant/config"),
      assistantApi<{ prompts: PromptView[] }>("/v1/assistant/prompts").catch(() => ({ prompts: [] })),
    ]);
    assistantConfigStore.set({
      config,
      prompts: promptsRes.prompts,
      loaded: true,
      loading: false,
    });
  } catch {
    assistantConfigStore.set({ loading: false });
  }
}

export async function saveAssistantConfig(patch: AssistantConfigChange): Promise<AssistantConfigView> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    const view = mockApi.saveConfig(patch);
    assistantConfigStore.set({ config: view });
    return view;
  }
  const view = await assistantApi<AssistantConfigView>("/v1/assistant/config", { body: patch });
  assistantConfigStore.set({ config: view });
  return view;
}

export async function testAssistantModel(body: Record<string, unknown>): Promise<ModelTestResult> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return { ok: true, firstMs: 180, totalMs: 420, reply: "（演示模式）测试响应正常。" };
  }
  return assistantApi<ModelTestResult>("/v1/assistant/config/test", { body, timeoutMs: 25_000 });
}

export async function fetchAssistantProviderModels(provider: string | ProviderPatch): Promise<string[]> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return mockApi.listModels(provider);
  }
  const r =
    typeof provider === "string"
      ? await assistantApi<{ models?: string[] }>(`/v1/assistant/config/models?provider=${encodeURIComponent(provider)}`)
      : await assistantApi<{ models?: string[] }>("/v1/assistant/config/models", { body: { provider }, timeoutMs: 20_000 });
  return Array.isArray(r.models) ? r.models : [];
}

export async function fetchVoiceCatalog(providerId: string): Promise<VoiceCatalogResponse> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return mockApi.voiceCatalog();
  }
  return assistantApi<VoiceCatalogResponse>(`/v1/assistant/config/voices?provider=${encodeURIComponent(providerId)}`);
}

export async function saveAssistantPrompt(id: PromptId, body: { text?: string; reset?: boolean }): Promise<PromptView> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    const updated = mockApi.savePrompt(id, body);
    assistantConfigStore.set((prev) => ({
      ...prev,
      prompts: prev.prompts.map((p) => (p.id === id ? updated : p)),
    }));
    return updated;
  }
  const updated = await assistantApi<PromptView>(`/v1/assistant/prompts/${encodeURIComponent(id)}`, { body });
  assistantConfigStore.set((prev) => ({
    ...prev,
    prompts: prev.prompts.map((p) => (p.id === id ? updated : p)),
  }));
  return updated;
}

export async function loadAssistantSettings(): Promise<AssistantSettings> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    const cur = normalizeAssistantSettings(mockApi.assistantSettings());
    assistantStore.set({ settings: cur });
    return cur;
  }
  const s = normalizeAssistantSettings(await assistantApi<AssistantSettings>("/v1/assistant/settings"));
  assistantStore.set({ settings: s });
  return s;
}

export async function updateAssistantSettings(patch: Partial<AssistantSettings>): Promise<AssistantSettings> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    const prev = assistantStore.get().settings;
    const saved = normalizeAssistantSettings(mockApi.saveAssistantSettings(patch));
    const next: AssistantSettings = {
      ...saved,
      plugins: resolveAssistantPlugins({
        ...resolveAssistantPlugins(prev.plugins),
        ...(patch.plugins ?? {}),
      }),
    };
    assistantStore.set({ settings: next });
    return next;
  }
  const next = normalizeAssistantSettings(await assistantApi<AssistantSettings>("/v1/assistant/settings", { body: patch }));
  assistantStore.set({ settings: next });
  return next;
}

export interface AssistantWebSearchProviderView {
  id: "brave" | "exa" | "tavily" | "perplexity" | "firecrawl" | "jina" | "searxng" | "duckduckgo";
  configured: boolean;
  keyless?: boolean;
  hint?: string | null;
  source: "server" | "override" | null;
}

export interface AssistantWebSearchView {
  order: AssistantWebSearchProviderView["id"][];
  fetchMode: "auto" | "direct";
  providers: AssistantWebSearchProviderView[];
}

const DEMO_WEB_SEARCH_VIEW: AssistantWebSearchView = {
  order: ["brave", "exa", "tavily", "perplexity", "firecrawl", "jina", "searxng", "duckduckgo"],
  fetchMode: "auto",
  providers: [
    { id: "brave", configured: true, hint: "demo", source: "server" },
    { id: "exa", configured: true, hint: "demo", source: "server" },
    { id: "firecrawl", configured: true, hint: "demo", source: "server" },
    { id: "tavily", configured: false, hint: null, source: null },
    { id: "perplexity", configured: false, hint: null, source: null },
    { id: "jina", configured: false, hint: null, source: null },
    { id: "searxng", configured: false, hint: null, source: null },
    { id: "duckduckgo", configured: true, keyless: true, hint: null, source: "server" },
  ],
};

export async function loadAssistantWebSearch(): Promise<AssistantWebSearchView> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return DEMO_WEB_SEARCH_VIEW;
  }
  return assistantApi<AssistantWebSearchView>("/v1/assistant/web-search");
}

export async function saveAssistantWebSearch(patch: {
  order?: string[];
  fetchMode?: "auto" | "direct";
  keys?: Record<string, string | null>;
}): Promise<AssistantWebSearchView> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return {
      ...DEMO_WEB_SEARCH_VIEW,
      ...(patch.fetchMode ? { fetchMode: patch.fetchMode } : {}),
    };
  }
  return assistantApi<AssistantWebSearchView>("/v1/assistant/web-search", { body: patch });
}
