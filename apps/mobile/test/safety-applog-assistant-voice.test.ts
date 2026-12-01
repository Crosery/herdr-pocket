import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantItem, AssistantState, ServerFrame } from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileVoiceAssistantShimsInstalled";
const asyncMap = new Map<string, string>();
const secureMap = new Map<string, string>();

async function ensurePlatformShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  g.__hpVAsyncStorage = asyncMap;
  g.__hpVSecureStore = secureMap;
  g.__hpVPocketNative = null;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  const virtualModules = new Map<string, string>([
    [
      "@react-native-async-storage/async-storage",
      `
        export default {
          async getItem(k) { const m = globalThis.__hpVAsyncStorage; return m.has(k) ? m.get(k) : null; },
          async setItem(k, v) { globalThis.__hpVAsyncStorage.set(k, String(v)); },
          async removeItem(k) { globalThis.__hpVAsyncStorage.delete(k); },
        };
      `,
    ],
    [
      "expo-secure-store",
      `
        export async function getItemAsync(k) { const m = globalThis.__hpVSecureStore; return m.has(k) ? m.get(k) : null; }
        export async function setItemAsync(k, v) { globalThis.__hpVSecureStore.set(k, String(v)); }
        export async function deleteItemAsync(k) { globalThis.__hpVSecureStore.delete(k); }
      `,
    ],
    [
      "expo-router",
      `
        export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };
        export function useFocusEffect() {}
      `,
    ],
    [
      "react-native-reanimated",
      `
        export const Easing = { bezier: () => (t) => t };
        export function makeMutable(v) { return { value: v }; }
        export function withTiming(v) { return v; }
      `,
    ],
    [
      "react-native",
      `
        export const Platform = { OS: "ios", Version: "18.0", constants: {} };
        export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
        export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
        export const Dimensions = { get: () => ({ width: 390, height: 844 }), addEventListener() { return { remove() {} }; } };
        export const PixelRatio = { get: () => 3 };
        export const Linking = { openURL: async () => {} };
      `,
    ],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (virtualModules.has(specifier)) {
        return { url: `virtual:${specifier}`, shortCircuit: true };
      }
      if (specifier.endsWith("modules/pocket-native")) {
        return { url: "virtual:pocket-native", shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual:pocket-native") {
        return {
          format: "module",
          source: "export const PocketNative = null;",
          shortCircuit: true,
        };
      }
      if (url.startsWith("virtual:")) {
        return {
          format: "module",
          source: virtualModules.get(url.slice("virtual:".length))!,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
}

await ensurePlatformShims();

const { applog, uploadAppLog } = (await import("../src/lib/applog.ts")) as typeof import("../src/lib/applog.ts");
const { clearToken, loadToken, saveToken } = (await import("../src/lib/auth.ts")) as typeof import("../src/lib/auth.ts");
const { useLive, useSettings } = (await import("../src/lib/store.ts")) as typeof import("../src/lib/store.ts");
const {
  DEFAULT_ASSISTANT_PLUGINS,
  applyAssistantState,
  onAssistantFrame,
  resolveAssistantPlugins,
  setAssistantWatching,
  upsertItem,
  useAssistant,
} = (await import("../src/lib/assistant.ts")) as typeof import("../src/lib/assistant.ts");
const {
  chars,
  keyLine,
  modelKey,
  onAssistantConfigFrame,
  onLinkBack,
  providerName,
  speedLine,
  useAssistantConfig,
} = (await import("../src/lib/assistantConfig.ts")) as typeof import("../src/lib/assistantConfig.ts");
const { isMockServer, mockApi, mockAssistant, mockLink } = (await import(
  "../src/lib/mock.ts"
)) as typeof import("../src/lib/mock.ts");
const {
  VOICEPRINT_MODEL_VERSION,
  applyCallEvent,
  applyCallLevel,
  callLevel,
  callPhase,
  dismissCallMessage,
  isVoiceprintLegacy,
  useVoice,
} = (await import("../src/lib/voice.ts")) as typeof import("../src/lib/voice.ts");
const {
  isMobileVoiceCancelError,
  startMobileVoiceModelDownload,
} = (await import("../src/lib/voiceModelDownload.ts")) as typeof import("../src/lib/voiceModelDownload.ts");

// ---------------------------------------------------------------------------
// applog.ts (Redaction & Clipping & Ring Buffer)
// ---------------------------------------------------------------------------

test("applog redacts Bearer/Basic/hp_ tokens and query secrets, clips long strings, and retries on 5xx", async () => {
  const origFetch = globalThis.fetch;
  const captured: Array<{ entries: Array<{ msg: string; data?: Record<string, unknown> }> }> = [];
  let statusToReturn = 503;

  try {
    useSettings.getState().set({ server: "https://pocket.example.com" });
    await saveToken("hp_test_device_token_12345");
    assert.equal(await loadToken(), "hp_test_device_token_12345");

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        entries: Array<{ msg: string; data?: Record<string, unknown> }>;
      };
      captured.push(body);
      return new Response("{}", { status: statusToReturn });
    }) as typeof fetch;

    applog(
      "warn",
      "security",
      "Auth failed: Bearer superSecretToken12345 Basic dXNlcjpwYXNz hp_abcd12345678 https://pocket.example.com/?token=rawtok&key=rawkey&secret=rawsec&password=rawpw",
      {
        longVal: "x".repeat(600),
        nestedToken: "Bearer anotherSecret98765",
        omitted: undefined,
      },
    );

    // 503 keeps entries in ring for retry
    await uploadAppLog();
    assert.equal(captured.length, 1);

    // Next attempt with 200 drains the same retained entries
    statusToReturn = 200;
    await uploadAppLog();
    assert.equal(captured.length, 2);

    const entry = captured[1]!.entries.find((e) => e.msg.includes("Auth failed:"))!;
    assert.ok(entry);
    assert.equal(entry.msg.includes("superSecretToken12345"), false);
    assert.equal(entry.msg.includes("dXNlcjpwYXNz"), false);
    assert.equal(entry.msg.includes("hp_abcd12345678"), false);
    assert.equal(entry.msg.includes("rawtok"), false);
    assert.equal(entry.msg.includes("rawkey"), false);
    assert.equal(entry.msg.includes("rawsec"), false);
    assert.equal(entry.msg.includes("rawpw"), false);
    assert.ok(entry.msg.includes("Bearer ***"));
    assert.ok(entry.msg.includes("Basic ***"));
    assert.ok(entry.msg.includes("hp_***"));
    assert.equal(String(entry.data?.nestedToken), "Bearer ***");
    assert.equal(String(entry.data?.longVal).length, 501); // 500 chars + "…"
    assert.equal("omitted" in (entry.data ?? {}), false);
  } finally {
    globalThis.fetch = origFetch;
    await clearToken();
    assert.equal(await loadToken(), null);
  }
});

// ---------------------------------------------------------------------------
// assistant.ts
// ---------------------------------------------------------------------------

test("assistant plugin resolution, time-sorted upsert, 200-item cap, unread notices, and frame dispatch", () => {
  assert.deepEqual(resolveAssistantPlugins(undefined), DEFAULT_ASSISTANT_PLUGINS);
  assert.deepEqual(resolveAssistantPlugins({ herdr: false, browser: true, webhooks: true }), {
    herdr: false,
    uniflo: true,
    browser: true,
    workspace: false,
    webfetch: false,
    webhooks: true,
  });

  // applyAssistantState sorts items by ts and initializes state
  const state: AssistantState = {
    items: [
      { id: "i2", role: "assistant", text: "second", ts: 200 },
      { id: "i1", role: "user", text: "first", ts: 100 },
    ],
    busy: false,
    ready: true,
    voice: true,
    model: "demo-model",
    reminders: [],
    settings: { confirm: "always", plugins: { workspace: true }, webhooks: [] },
  };
  applyAssistantState(state);
  assert.deepEqual(
    useAssistant.getState().items.map((x) => x.id),
    ["i1", "i2"],
  );
  assert.equal(useAssistant.getState().confirm, "always");
  assert.equal(useAssistant.getState().plugins.workspace, true);

  // Unread increments for role==="notice" only while not watching, and resets on setAssistantWatching(true)
  useAssistant.setState({ unread: 0 });
  setAssistantWatching(false);
  const notice: AssistantItem = { id: "n1", role: "notice", text: "Agent finished", ts: 150 };
  assert.equal(onAssistantFrame({ type: "assistant_item", item: notice } as ServerFrame), true);
  assert.equal(useAssistant.getState().unread, 1);
  // Inserted in timestamp order between i1 (100) and i2 (200)
  assert.deepEqual(
    useAssistant.getState().items.map((x) => x.id),
    ["i1", "n1", "i2"],
  );

  // Updating an item with newer ts moves it past later items
  upsertItem({ id: "i1", role: "user", text: "moved", ts: 300 });
  assert.deepEqual(
    useAssistant.getState().items.map((x) => x.id),
    ["n1", "i2", "i1"],
  );

  setAssistantWatching(true);
  assert.equal(useAssistant.getState().unread, 0);
  upsertItem({ id: "n2", role: "notice", text: "Read immediately", ts: 310 });
  assert.equal(useAssistant.getState().unread, 0);

  // Busy frame & unknown frame handling
  assert.equal(onAssistantFrame({ type: "assistant_busy", busy: true, label: "查询中" } as ServerFrame), true);
  assert.equal(useAssistant.getState().busy, true);
  assert.equal(useAssistant.getState().busyLabel, "查询中");
  assert.equal(onAssistantFrame({ type: "pong", t: 1 } as ServerFrame), false);

  // 200-item ring cap
  for (let k = 0; k < 210; k++) {
    upsertItem({ id: `bulk-${k}`, role: "user", text: `m${k}`, ts: 1000 + k });
  }
  assert.equal(useAssistant.getState().items.length, 200);
  assert.equal(useAssistant.getState().items[199]!.id, "bulk-209");
});

// ---------------------------------------------------------------------------
// assistantConfig.ts
// ---------------------------------------------------------------------------

test("assistantConfig formatting helpers and stale/rev tracking work deterministically", () => {
  assert.equal(modelKey({ provider: "custom", model: "demo-1" }), "custom:demo-1");
  assert.equal(providerName({ id: "custom", label: "Gateway" }), "Gateway");
  assert.equal(providerName({ id: "custom" }), "custom");
  assert.equal(providerName(undefined, "fallback"), "fallback");

  assert.equal(keyLine({ set: false, hint: null, from: null }), "未设置");
  assert.equal(keyLine({ set: true, hint: "a1b2", from: "phone" }), "已设置 ··a1b2 · App 里设的");
  assert.equal(keyLine({ set: true, hint: null, from: "server" }), "已设置 · 服务器上的");

  assert.equal(speedLine({ firstMs: 1250, totalMs: 2400 }), "首字 1.3 秒 · 全部 2.4 秒");
  assert.equal(speedLine({ firstMs: undefined, totalMs: 500 }), "全部 0.5 秒");
  assert.equal(speedLine({}), "");

  assert.equal(chars(0), "0 字");
  assert.equal(chars(999), "999 字");
  assert.equal(chars(1234), "1,234 字");
  assert.equal(chars(1_000_000), "1,000,000 字");

  // onAssistantConfigFrame marks stale only when incoming rev > local rev
  useAssistantConfig.setState({
    config: {
      rev: 5,
      name: "小羊",
      providers: [],
      models: [],
      voice: { provider: null, key: { set: false, hint: null, from: null } },
      edited: false,
      warnings: [],
    },
    configStale: false,
    prompts: [],
    promptsStale: false,
  });
  onAssistantConfigFrame({ type: "assistant_config", what: "config", rev: 5, by: "other" });
  assert.equal(useAssistantConfig.getState().configStale, false);
  onAssistantConfigFrame({ type: "assistant_config", what: "config", rev: 6, by: "other" });
  assert.equal(useAssistantConfig.getState().configStale, true);

  onAssistantConfigFrame({ type: "assistant_config", what: "prompts", rev: 2, by: "other" });
  assert.equal(useAssistantConfig.getState().promptsStale, true);

  useAssistantConfig.setState({ configStale: false, promptsStale: false });
  onLinkBack();
  assert.equal(useAssistantConfig.getState().configStale, true);
  assert.equal(useAssistantConfig.getState().promptsStale, true);
});

// ---------------------------------------------------------------------------
// mock.ts
// ---------------------------------------------------------------------------

test("mock mode helpers identify mock:// servers and mockLink serves in-memory RPCs cleanly", async () => {
  assert.equal(isMockServer("mock://demo"), true);
  assert.equal(isMockServer("mock://perf"), true);
  assert.equal(isMockServer("https://pocket.example.com"), false);
  assert.equal(isMockServer(null), false);
  assert.equal(isMockServer(undefined), false);
  assert.equal(isMockServer(""), false);

  const paired = await mockApi.pair("DEMO-1234", "Test Phone", "ios");
  assert.ok(paired.token.length > 0);
  assert.equal(paired.device.name, "Test Phone");

  const code = await mockApi.createPairCode("viewer");
  assert.ok(code.code.length > 0);
  assert.ok(code.link.includes("pocket.example.com"));

  const st = mockAssistant.state();
  assert.equal(st.ready, true);
  assert.ok(Array.isArray(st.items));

  useSettings.getState().set({ server: "mock://demo" });
  const link = mockLink();
  try {
    assert.equal(useLive.getState().link, "connecting");
    // Semantic wait on store state transition (connecting -> online)
    await new Promise<void>((resolve) => {
      if (useLive.getState().link === "online") return resolve();
      const unsub = useLive.subscribe((s) => {
        if (s.link === "online") {
          unsub();
          resolve();
        }
      });
    });
    const hostIds = Object.keys(useLive.getState().agents);
    assert.ok(hostIds.length >= 1);
    const list = (await link.call(hostIds[0]!, "agents.list", {}, 5000)) as { agents: unknown[] };
    assert.ok(Array.isArray(list.agents) && list.agents.length > 0);
  } finally {
    link.close();
    useLive.getState().reset();
  }
});

// ---------------------------------------------------------------------------
// voice.ts & voiceModelDownload.ts
// ---------------------------------------------------------------------------

test("voice state helpers enforce legacy detection, phase priority ladder, and call event transitions", () => {
  assert.equal(isVoiceprintLegacy(null), false);
  assert.equal(isVoiceprintLegacy(undefined), false);
  assert.equal(isVoiceprintLegacy({ modelVersion: VOICEPRINT_MODEL_VERSION }), false);
  assert.equal(isVoiceprintLegacy({ modelVersion: "old-v1" }), true);
  assert.equal(isVoiceprintLegacy({}), true);

  // callPhase strict priority: connecting > speaking > thinking (task|waiting) > muted > listening > idle
  const allOn = { status: "connecting" as const, speaking: true, task: { id: "t", title: "t", status: "running" as const }, waiting: true, muted: true, listening: true };
  assert.equal(callPhase(allOn), "connecting");
  assert.equal(callPhase({ ...allOn, status: "ready" }), "speaking");
  assert.equal(callPhase({ ...allOn, status: "ready", speaking: false }), "thinking");
  assert.equal(callPhase({ ...allOn, status: "ready", speaking: false, task: null }), "thinking");
  assert.equal(callPhase({ ...allOn, status: "ready", speaking: false, task: null, waiting: false }), "muted");
  assert.equal(callPhase({ ...allOn, status: "ready", speaking: false, task: null, waiting: false, muted: false }), "listening");
  assert.equal(callPhase({ ...allOn, status: "ready", speaking: false, task: null, waiting: false, muted: false, listening: false }), "idle");

  // applyCallEvent lifecycle with positive turn IDs (turn >= 1)
  useVoice.setState({ status: "ready", muted: false, speaking: false, listening: false, waiting: false, task: null, lines: [], message: null });
  applyCallEvent("input.speech.started", { turn: 1 });
  assert.equal(useVoice.getState().listening, true);

  applyCallEvent("input.transcript.updated", { turn: 1, text: "Check" });
  assert.equal(useVoice.getState().lines.length, 1);
  assert.equal(useVoice.getState().lines[0]!.final, false);

  applyCallEvent("input.speech.stopped", { turn: 1 });
  assert.equal(useVoice.getState().listening, false);

  applyCallEvent("input.transcript.done", { turn: 1, text: "Check status" });
  assert.equal(useVoice.getState().waiting, true);
  assert.equal(useVoice.getState().lines[0]!.id, "u:1");
  assert.equal(useVoice.getState().lines[0]!.final, true);

  applyCallEvent("response.audio.started", { turn_id: 1 });
  assert.equal(useVoice.getState().speaking, true);
  assert.equal(useVoice.getState().waiting, false);

  applyCallEvent("output.transcript.updated", { turn_id: 1, run_id: "r1", text: "All agents" });
  applyCallEvent("response.interrupted", { turn_id: 1, run_id: "r1", text: "All agents" });
  assert.equal(useVoice.getState().speaking, false);
  assert.equal(useVoice.getState().lines[1]!.text, "All agents…");
  assert.equal(useVoice.getState().lines[1]!.final, true);

  applyCallEvent("relay.task", { id: "tk1", title: "Reading logs", status: "running" });
  assert.equal(useVoice.getState().task?.title, "Reading logs");
  applyCallEvent("relay.task", { id: "tk1", title: "Reading logs", status: "done" });
  assert.equal(useVoice.getState().task, null);

  applyCallEvent("error", { error: { code: "rate_limit" } });
  assert.equal(useVoice.getState().message, "语音服务报错：rate_limit");
  dismissCallMessage();
  assert.equal(useVoice.getState().message, null);

  // applyCallLevel clamps level into [0, 1] and mutes mic when muted & not speaking
  useVoice.setState({ status: "ready", speaking: false, muted: true });
  applyCallLevel(0.8, 0.0);
  assert.equal(callLevel.value, 0);
  useVoice.setState({ muted: false });
  applyCallLevel(1.5, 0.0);
  assert.equal(callLevel.value, 1);
  applyCallLevel(-0.5, 0.0);
  assert.equal(callLevel.value, 0);

  // Clear wait timer cleanly via response.ended
  applyCallEvent("response.ended", { turn_id: 1 });
});

test("voiceModelDownload classifies cancel errors and fails gracefully without native module", async () => {
  assert.equal(isMobileVoiceCancelError(undefined), false);
  assert.equal(isMobileVoiceCancelError(null), false);
  assert.equal(isMobileVoiceCancelError(""), false);
  assert.equal(isMobileVoiceCancelError("已取消下载"), true);
  assert.equal(isMobileVoiceCancelError("User cancelled request"), true);
  assert.equal(isMobileVoiceCancelError("network timeout"), false);

  const res = await startMobileVoiceModelDownload("sv", "声纹模型");
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.cancelled, false);
    assert.ok(typeof res.error === "string" && res.error.length > 0);
  }
});
