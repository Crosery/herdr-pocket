/**
 * Permanent P0/P1 regression suite for Mobile ChatUI stability, 676ms JS freeze
 * elimination, and single-trip Mobile Model + Effort Picker (`v0.3.47-beta.1`).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, AgentModelsResult, ConvEvent } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  nodeFs,
  nodePath,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_V0347B1_MOBILE_HOST__";
const STORAGE_KEY = "__HP_V0347B1_STORAGE__";
const SET_ITEM_LOG_KEY = "__HP_V0347B1_SET_ITEM_LOG__";
const SECURE_KEY = "__HP_V0347B1_SECURE__";
const RPC_LOG_KEY = "__HP_V0347B1_RPC_LOG__";
const ATTACH_PROG_KEY = "__HP_V0347B1_ATTACH_PROG__";

const host = createInteractiveReactHost();
const storageMap = new Map<string, string>();
const setItemLog: Array<{ key: string; ts: number }> = [];
const secureMap = new Map<string, string>();
const rpcLog: Array<{ to: string; method: string; params: unknown; timeoutMs?: number }> = [];

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[STORAGE_KEY] = storageMap;
g[SET_ITEM_LOG_KEY] = setItemLog;
g[SECURE_KEY] = secureMap;
g[RPC_LOG_KEY] = rpcLog;
g[ATTACH_PROG_KEY] = null;

installMobileTsxHooks({
  namespace: "hp-v0347b1-mobile",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-v0347b1-mobile:pocket-native", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null;",
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${STORAGE_KEY}.get(k) ?? null; },
        async setItem(k, v) {
          globalThis.${SET_ITEM_LOG_KEY}.push({ key: k, ts: Date.now() });
          globalThis.${STORAGE_KEY}.set(k, String(v));
        },
        async removeItem(k) { globalThis.${STORAGE_KEY}.delete(k); },
      };
    `,
    "expo-secure-store": `
      export async function getItemAsync(k) { return globalThis.${SECURE_KEY}.get(k) ?? null; }
      export async function setItemAsync(k, v) { globalThis.${SECURE_KEY}.set(k, String(v)); }
      export async function deleteItemAsync(k) { globalThis.${SECURE_KEY}.delete(k); }
    `,
    "expo-constants": `export default { expoConfig: { version: "0.3.47-beta.1" }, nativeAppVersion: "0.3.47-beta.1" };`,
    "expo-router": `export const router = { push() {}, replace() {}, back() {} }; export function useFocusEffect() {}`,
    "expo-linking": `export function openURL() { return Promise.resolve(true); } export function addEventListener() { return { remove() {} }; } export async function getInitialURL() { return null; }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t }; export default {};`,
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Platform = { OS: "ios", Version: "18.0", select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export const PixelRatio = { get: () => 3 };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "./ModelBrandIcon": `
      import { createElement } from "react";
      export function ModelBrandIcon(props) { return createElement("ModelBrandIcon", props); }
    `,
    "./pocket": `
      import { createElement } from "react";
      export function PocketSheet(props) {
        if (!props.visible) return null;
        return createElement("PocketSheet", props, props.headerRight, props.children, props.footer);
      }
      export function PocketButton(props) {
        return createElement("Pressable", { accessibilityRole: "button", accessibilityLabel: props.a11y || String(props.children || ""), onPress: props.onPress, disabled: props.disabled, style: { minHeight: 44 } },
          createElement("Text", null, props.children),
        );
      }
      export function PocketSearch(props) {
        return createElement("TextInput", props);
      }
      export function PocketSpinner(props) {
        return createElement("PocketSpinner", props);
      }
    `,
    "./relay": `
      export class RelayError extends Error {
        constructor(code, message, uncertain = false) { super(message); this.code = code; this.uncertain = uncertain; }
      }
      export async function call(to, method, params, timeoutMs) {
        globalThis.${RPC_LOG_KEY}.push({ to, method, params, timeoutMs });
        if (typeof globalThis.__HP_V0347B1_RPC_HANDLER__ === "function") {
          return globalThis.__HP_V0347B1_RPC_HANDLER__(to, method, params, timeoutMs);
        }
        return { ok: true };
      }
    `,
    "./attach": `
      export class SendCancelledError extends Error {}
      export function sameMessage(a, b) { return a === b; }
      export function releaseStagedAttachments() {}
      export function canReadStagedFiles() { return true; }
      export async function sendWithPictures(_agent, text, _pics, _delivery, opts) {
        if (typeof globalThis.${ATTACH_PROG_KEY} === "function") {
          await globalThis.${ATTACH_PROG_KEY}(opts);
        }
        return { accepted: { ok: true }, sent: text, paths: [] };
      }
    `,
  },
});

const { closeStreamingMarkdown } = await import("../src/lib/streamingMarkdownHelper.ts");
const {
  MODEL_CATALOG_CACHE_TTL_MS,
  buildModelCatalogCacheKey,
  classifyModelSwitchError,
  classifyModelSwitchResponse,
  clearRememberedModelEffortsForTest,
  getCachedAgentModels,
  getRememberedModelEffort,
  invalidateCachedAgentModels,
  rememberModelEffort,
  setCachedAgentModels,
} = await import("../src/lib/modelSwitchStatus.ts");
const {
  MOBILE_MODEL_SWITCH_GUARD_TTL_MS,
  isMobileSwitchGuardExpired,
  mergeFetchedModelDataWithGuard,
  reconcileMobileGuardOnAgentUpdate,
} = await import("../src/lib/mobileModelSelection.ts");
const {
  DRAFT_FLUSH_DEBOUNCE_MS,
  clearMobileDraft,
  flushMobileDraftsNow,
  hydrateMobileDrafts,
  setMobileDraftText,
} = await import("../src/lib/drafts.ts");
const { sendOut, forget, useUploadProgress } = await import("../src/lib/outbox.ts");
const { usePending, useSettings, useLive } = await import("../src/lib/store.ts");
const { applog, getAppLogRingForTest, resetAppLogForTest } = await import("../src/lib/applog.ts");
const { getMobilePerfContext, setMobilePerfContext } = await import("../src/lib/perfTelemetry.ts");
const { combineOlderAndLiveEvents, foldEvents } = await import("../src/lib/chatFold.ts");
const {
  runDrainTick,
  scheduleMobilePendingSwitch,
  useMobileQueue,
} = await import("../src/lib/chatQueue.ts");
const { resetConsumedStreamKeysForTest, useSmoothStreamText } = await import("../src/lib/smoothStream.ts");
const { MobileModelPickerSheet } = await import("../src/components/MobileModelPickerSheet.tsx");

const mobileRoot = nodePath.resolve(nodePath.dirname(new URL(import.meta.url).pathname), "..");
const readMobileSrc = (rel: string) => nodeFs.readFileSync(nodePath.join(mobileRoot, rel), "utf8");

describe("1. closeStreamingMarkdown stabilizer", () => {
  test("auto-closes partial code fences, dangling emphasis, backticks, and incomplete links while preserving balanced markdown", () => {
    // Unclosed code fence (TS and Mermaid)
    assert.equal(closeStreamingMarkdown("```ts\nconst a = 1;"), "```ts\nconst a = 1;\n```");
    assert.equal(closeStreamingMarkdown("```mermaid\nflowchart TD\n  A --> B"), "```mermaid\nflowchart TD\n  A --> B\n```");
    assert.equal(closeStreamingMarkdown("~~~\nraw block"), "~~~\nraw block\n~~~");

    // Inline code backticks, bold, italic, strikethrough, incomplete link
    assert.equal(closeStreamingMarkdown("运行 `pnpm test"), "运行 `pnpm test`");
    assert.equal(closeStreamingMarkdown("这是 **加粗"), "这是 **加粗**");
    assert.equal(closeStreamingMarkdown("这是 ~~删除线"), "这是 ~~删除线~~");
    assert.equal(closeStreamingMarkdown("参考 [文档](https://pocket.example.com/guide"), "参考 [文档](https://pocket.example.com/guide)");

    // Balanced markdown stays identical (including bullet list `* item`)
    const balanced = "- 第一项\n* 第二项 **重点** 与 `code`\n\n```ts\nconst x = 1;\n```\n\n[链接](https://pocket.example.com)";
    assert.equal(closeStreamingMarkdown(balanced), balanced);
  });
});

describe("2. modelSwitchStatus honest verification, TTL cache & remembered effort", () => {
  test("classifies all 5 top-level statuses accurately and NEVER overwrites observed model when unconfirmed/rejected/failed", () => {
    const confirmed = classifyModelSwitchResponse(
      { modelId: "claude-sonnet-5", thinkingLevel: "high" },
      { status: "confirmed", appliedModel: "claude-sonnet-5", appliedEffort: "high" },
    );
    assert.equal(confirmed.status, "confirmed");
    assert.equal(confirmed.badgeLabel, "已确认");
    assert.equal(confirmed.shouldOverwriteObservedModel, true);
    assert.equal(confirmed.appliedModel, "claude-sonnet-5");
    assert.equal(confirmed.appliedEffort, "high");

    const fallback = classifyModelSwitchResponse(
      { modelId: "opus-preview" },
      { status: "fallback", appliedModel: "claude-sonnet-5", fallbackFrom: "opus-preview", reason: "模型不可用" },
    );
    assert.equal(fallback.status, "fallback");
    assert.equal(fallback.badgeLabel, "已回退");
    assert.equal(fallback.shouldOverwriteObservedModel, true);
    assert.equal(fallback.fallbackFrom, "opus-preview");
    assert.ok(fallback.errorTitle?.includes("claude-sonnet-5"));

    const unconfirmed = classifyModelSwitchResponse(
      { modelId: "gpt-5.4" },
      { status: "dispatched_unconfirmed", reason: "已派发至终端" },
    );
    assert.equal(unconfirmed.status, "dispatched_unconfirmed");
    assert.equal(unconfirmed.badgeLabel, "待终端确认");
    assert.equal(unconfirmed.shouldOverwriteObservedModel, false, "unconfirmed switch MUST NOT fake overwrite model");

    const rejected = classifyModelSwitchResponse(
      { modelId: "restricted-model" },
      { status: "rejected", reason: "HTTP 403 forbidden" },
    );
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.badgeLabel, "切换被拒绝");
    assert.equal(rejected.shouldOverwriteObservedModel, false);
    assert.ok(rejected.errorTitle && rejected.errorTitle.length > 0);

    const failed = classifyModelSwitchResponse(
      { modelId: "broken-model" },
      { status: "failed", reason: "HTTP 429 rate limit exceeded" },
    );
    assert.equal(failed.status, "failed");
    assert.equal(failed.badgeLabel, "切换失败");
    assert.equal(failed.shouldOverwriteObservedModel, false);
    assert.ok(failed.errorTitle?.includes("限流") || failed.errorTitle?.includes("额度"));

    const errOutcome = classifyModelSwitchError(new Error("request timeout"));
    assert.equal(errOutcome.status, "failed");
    assert.equal(errOutcome.shouldOverwriteObservedModel, false);
    assert.ok(errOutcome.errorTitle?.includes("等太久"));

    // Legacy host single mismatched `application: "observed"` frame MUST report pending confirmation, NEVER infer fallback
    const legacyMismatch = classifyModelSwitchResponse(
      { modelId: "gpt-5.4" },
      { ok: true, application: "observed", currentModel: "gpt-5.3" },
    );
    assert.equal(legacyMismatch.status, "dispatched_unconfirmed");
    assert.equal(legacyMismatch.shouldOverwriteObservedModel, false);
  });

  test("remembers per-model effort, enforces 30s catalog cache TTL, and expires sticky modelSwitchGuard", () => {
    clearRememberedModelEffortsForTest();
    rememberModelEffort("anthropic/claude-sonnet-5", "high");
    assert.equal(getRememberedModelEffort("anthropic/claude-sonnet-5", ["low", "medium", "high"]), "high");
    assert.equal(getRememberedModelEffort("anthropic/claude-sonnet-5", ["low", "medium"]), undefined);

    const cacheKey = buildModelCatalogCacheKey("dev1/hc:a1", "s1", 100);
    const catalog: AgentModelsResult = {
      harness: "claude",
      currentModel: "claude-sonnet-5",
      canSwitch: true,
      models: [{ id: "claude-sonnet-5", label: "Claude Sonnet 5", source: "current" }],
    };
    setCachedAgentModels(cacheKey, catalog, 10_000);
    assert.deepEqual(getCachedAgentModels(cacheKey, 10_000 + MODEL_CATALOG_CACHE_TTL_MS - 1), catalog);
    assert.equal(getCachedAgentModels(cacheKey, 10_000 + MODEL_CATALOG_CACHE_TTL_MS + 1), null);
    setCachedAgentModels(cacheKey, catalog, 20_000);
    invalidateCachedAgentModels("dev1/hc:a1");
    assert.equal(getCachedAgentModels(cacheKey, 20_001), null);

    // Sticky guard TTL expiration
    const guard = {
      key: "dev1/hc:a1",
      baseModel: "claude-sonnet-4",
      requestedModel: "anthropic/claude-sonnet-5",
      currentModel: "anthropic/claude-sonnet-5",
      createdAt: 1_000,
    };
    assert.equal(isMobileSwitchGuardExpired(guard, 1_000 + MOBILE_MODEL_SWITCH_GUARD_TTL_MS), false);
    assert.equal(isMobileSwitchGuardExpired(guard, 1_000 + MOBILE_MODEL_SWITCH_GUARD_TTL_MS + 1), true);
    assert.equal(
      reconcileMobileGuardOnAgentUpdate(
        guard,
        { key: "dev1/hc:a1", model: "claude-sonnet-4", harness: "claude" },
        1_000 + MOBILE_MODEL_SWITCH_GUARD_TTL_MS + 10,
      ),
      null,
    );
    const mergedAfterTtl = mergeFetchedModelDataWithGuard(
      catalog,
      { ...catalog, currentModel: "claude-sonnet-4" },
      guard,
      "claude",
      false,
      1_000 + MOBILE_MODEL_SWITCH_GUARD_TTL_MS + 10,
    );
    assert.equal(mergedAfterTtl.currentModel, "claude-sonnet-4");
  });
});

describe("3. JS freeze elimination: drafts debounce, outbox non-persisted uploadProgress & deferred perf.freeze", () => {
  test("drafts.ts debounces keystroke persistence and flushes immediately on clear/explicit flush", async () => {
    storageMap.clear();
    setItemLog.length = 0;
    await hydrateMobileDrafts();
    setItemLog.length = 0;

    for (const chunk of ["h", "he", "hel", "hell", "hello"]) {
      setMobileDraftText("agent-debounce", chunk);
    }
    assert.equal(setItemLog.length, 0, "rapid keystrokes must NOT synchronously flood AsyncStorage.setItem");

    await new Promise((r) => setTimeout(r, DRAFT_FLUSH_DEBOUNCE_MS + 60));
    assert.equal(setItemLog.length, 1, "debounced typing must coalesce into exactly 1 AsyncStorage write");
    assert.equal(JSON.parse(storageMap.get("herdr-pocket-mobile-drafts-v1") ?? "{}")["agent-debounce"], "hello");

    clearMobileDraft("agent-debounce");
    await flushMobileDraftsNow();
    assert.equal(JSON.parse(storageMap.get("herdr-pocket-mobile-drafts-v1") ?? "{}")["agent-debounce"], undefined);
  });

  test("outbox.ts isolates high-frequency uploadProgress from persisted usePending store", async () => {
    usePending.setState({ byAgent: {} });
    useUploadProgress.setState({ byId: {} });
    const progressObserved: number[] = [];
    let pendingUploadProgressSeen: unknown = null;

    g[ATTACH_PROG_KEY] = async (opts: { onProgress?: (p: { pct: number; fileName: string; fileIndex: number; fileCount: number; mode: "direct" | "relay" }) => void }) => {
      for (const pct of [10, 40, 75, 95]) {
        opts.onProgress?.({ pct, fileName: "demo.pdf", fileIndex: 1, fileCount: 1, mode: "direct" });
        const list = usePending.getState().byAgent["dev1/hc:up"] ?? [];
        const id = list[0]?.id;
        if (id) {
          const liveProg = useUploadProgress.getState().byId[id];
          if (liveProg) progressObserved.push(liveProg.pct);
          pendingUploadProgressSeen = list[0]?.uploadProgress;
        }
      }
    };

    const agent = {
      key: "dev1/hc:up",
      deviceId: "dev1",
      localId: "up",
      source: "hc",
      harness: "claude",
      status: "idle",
      updatedAt: Date.now(),
    } as Agent;

    const res = await sendOut(agent, "上传测试");
    assert.equal(res.ok, true);
    assert.deepEqual(progressObserved, [10, 40, 75, 95]);
    assert.equal(pendingUploadProgressSeen, undefined, "persisted usePending must NEVER be patched with high-frequency uploadProgress");
    assert.equal(Object.keys(useUploadProgress.getState().byId).length, 0, "uploadProgress must clear once send completes");
    const ids = (usePending.getState().byAgent[agent.key] ?? []).map((x) => x.id);
    if (ids.length) forget(agent.key, ids);
  });

  test("applog.ts removes perf.freeze from IMMEDIATE_UPLOAD_KINDS and supports deferred post-freeze upload + safe route context", async () => {
    const applogSrc = readMobileSrc("src/lib/applog.ts");
    const immBlock = applogSrc.slice(applogSrc.indexOf("IMMEDIATE_UPLOAD_KINDS"), applogSrc.indexOf("]);", applogSrc.indexOf("IMMEDIATE_UPLOAD_KINDS")) + 3);
    assert.equal(immBlock.includes("perf.freeze"), false, "perf.freeze must be removed from IMMEDIATE_UPLOAD_KINDS");

    setMobilePerfContext("agent/chat");
    assert.equal(getMobilePerfContext().route, "agent/chat");

    resetAppLogForTest();
    useSettings.setState({ server: "https://pocket.example.com" });
    secureMap.set("token", "hp_demo_test_token");
    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    try {
      applog("error", "perf.freeze", "mobile js thread blocked 676ms", { blockMs: 676 }, { deferUploadMs: 1_500 });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(fetchCount, 0, "deferred perf.freeze log must NOT immediately burst upload upon unfreezing");
      assert.ok(getAppLogRingForTest().some((e) => e.kind === "perf.freeze"));
    } finally {
      resetAppLogForTest();
      globalThis.fetch = origFetch;
    }
  });
});

describe("4. chatFold dedup & chatQueue non-deadlocking queued switch", () => {
  test("chatFold deduplicates [Image #1] vs uploaded file path and partial->finalized different-ID messages beyond 15s", () => {
    const events: ConvEvent[] = [
      { id: "u1", session: "s1", ts: 1000, pos: "1", kind: "user_message", text: "看看这张图\n[Image #1]" },
      { id: "u2", session: "s1", ts: 1500, pos: "1", kind: "user_message", text: "看看这张图\n/workspace/demo/shot.png" },
      { id: "a-stream", session: "s1", ts: 2000, pos: "2", kind: "assistant_message", text: "正在分析", partial: true },
      // 45 seconds later, finalized with a different event id!
      { id: "a-final", session: "s1", ts: 47_000, pos: "2", kind: "assistant_message", text: "正在分析图片内容，已完成。", partial: false },
    ];
    const rows = foldEvents(events, "standard");
    const users = rows.filter((r) => r.type === "user");
    const assistants = rows.filter((r) => r.type === "assistant");
    assert.equal(users.length, 1, "[Image #1] and uploaded file path echo must coalesce into 1 user row");
    assert.ok(users[0]?.type === "user" && users[0].text.includes("/workspace/demo/shot.png"));
    assert.equal(assistants.length, 1, "partial -> finalized different-ID messages > 15s apart must coalesce into 1 row");
    assert.equal(assistants[0]?.type === "assistant" && assistants[0].id, "a-final");
    assert.equal(assistants[0]?.type === "assistant" && assistants[0].streaming, undefined);

    // combineOlderAndLiveEvents fast-path equivalence
    const older: ConvEvent[] = [{ id: "o1", session: "s1", ts: 100, pos: "0", kind: "user_message", text: "older" }];
    const live1: ConvEvent[] = [{ id: "l1", session: "s1", ts: 500, pos: "1", kind: "assistant_message", text: "hi", partial: true }];
    const live2: ConvEvent[] = [...live1, { id: "l2", session: "s1", ts: 600, pos: "2", kind: "assistant_message", text: "there" }];
    assert.deepEqual(combineOlderAndLiveEvents(older, live1).map((e) => e.id), ["o1", "l1"]);
    assert.deepEqual(combineOlderAndLiveEvents(older, live2).map((e) => e.id), ["o1", "l1", "l2"]);
  });

  test("chatQueue uses 30_000ms timeout and does NOT deadlock pendingSwitch.failure on unconfirmed dispatch", async () => {
    rpcLog.length = 0;
    const agent: Agent = {
      key: "dev1/hc:claude-q",
      deviceId: "dev1",
      localId: "claude-q",
      source: "hc",
      harness: "claude",
      status: "idle",
      isShell: false,
      model: "claude-sonnet-4",
      sessionKey: "claude:q1",
      programPid: 42,
      updatedAt: Date.now(),
    };
    useLive.setState({ agents: { dev1: [agent] }, devices: { dev1: { id: "dev1", name: "Demo", online: true } as any } });
    g.__HP_V0347B1_RPC_HANDLER__ = async (_to: string, method: string) => {
      if (method === "agent.setModel") return { ok: true, status: "dispatched_unconfirmed", application: "submitted" };
      if (method === "agent.models") return { harness: "claude", currentModel: "claude-sonnet-4", canSwitch: true, models: [] };
      return { ok: true };
    };

    scheduleMobilePendingSwitch(agent, { modelId: "claude-sonnet-5" });
    runDrainTick();
    await new Promise((r) => setTimeout(r, 25));

    const setCall = rpcLog.find((c) => c.method === "agent.setModel");
    assert.equal(setCall?.timeoutMs, 30_000, "queued agent.setModel must use 30_000ms timeout");
    assert.equal(
      useMobileQueue.getState().pendingSwitchByAgent[agent.key],
      undefined,
      "unconfirmed dispatch must NOT deadlock pendingSwitch.failure",
    );
    g.__HP_V0347B1_RPC_HANDLER__ = null;
  });

  test("chatQueue blocks rejected/failed receipts even when readback reports the same model (0 reads) and preserves session-replaced failure during unconfirmed dispatch", async () => {
    for (const status of ["rejected", "failed"] as const) {
      rpcLog.length = 0;
      const agent: Agent = {
        key: `dev1/hc:omp-${status}`,
        deviceId: "dev1",
        localId: `omp-${status}`,
        source: "hc",
        harness: "omp",
        status: "idle",
        isShell: false,
        model: "other-model",
        sessionKey: `omp:${status}`,
        programPid: 77,
        updatedAt: Date.now(),
      };
      useMobileQueue.getState().clearAgent(agent.key);
      useLive.setState({ agents: { dev1: [agent] }, devices: { dev1: { id: "dev1", name: "Demo", online: true } as any } });
      g.__HP_V0347B1_RPC_HANDLER__ = async (_to: string, method: string) => {
        if (method === "agent.setModel") return { ok: true, status, reason: "denied" };
        if (method === "agent.models") return { harness: "omp", currentModel: "chat", canSwitch: true, models: [] };
        return { ok: true };
      };

      scheduleMobilePendingSwitch(agent, { modelId: "chat" });
      runDrainTick();
      await new Promise((r) => setTimeout(r, 25));

      const readCalls = rpcLog.filter((c) => c.method === "agent.models");
      assert.equal(readCalls.length, 0, `${status} receipt must trigger 0 agent.models reads`);
      assert.equal(
        useMobileQueue.getState().pendingSwitchByAgent[agent.key]?.failure,
        "denied",
        `${status} receipt must block dependent prompts even when readback would report the same model`,
      );
      useMobileQueue.getState().clearAgent(agent.key);
    }

    // Session replaced while awaiting an unconfirmed dispatch must surface "会话已更换" instead of clearing pendingSwitch
    rpcLog.length = 0;
    const swappable: Agent = {
      key: "dev1/hc:omp-swap",
      deviceId: "dev1",
      localId: "omp-swap",
      source: "hc",
      harness: "omp",
      status: "idle",
      isShell: false,
      model: "old-model",
      sessionKey: "omp:s1",
      programPid: 88,
      updatedAt: Date.now(),
    };
    useMobileQueue.getState().clearAgent(swappable.key);
    useLive.setState({ agents: { dev1: [swappable] }, devices: { dev1: { id: "dev1", name: "Demo", online: true } as any } });
    g.__HP_V0347B1_RPC_HANDLER__ = async (_to: string, method: string) => {
      if (method === "agent.setModel") {
        // Simulate session rotation while agent.setModel / verification is in flight
        useLive.setState({
          agents: { dev1: [{ ...swappable, sessionKey: "omp:s2", programPid: 99 }] },
          devices: { dev1: { id: "dev1", name: "Demo", online: true } as any },
        });
        return { ok: true, status: "dispatched_unconfirmed", application: "submitted" };
      }
      if (method === "agent.models") return { harness: "omp", currentModel: "old-model", canSwitch: true, models: [] };
      return { ok: true };
    };

    scheduleMobilePendingSwitch(swappable, { modelId: "chat" });
    runDrainTick();
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(
      useMobileQueue.getState().pendingSwitchByAgent[swappable.key]?.failure,
      "会话已更换",
      "session replacement during unconfirmed dispatch must NEVER be swallowed",
    );
    useMobileQueue.getState().clearAgent(swappable.key);
    g.__HP_V0347B1_RPC_HANDLER__ = null;
  });
});

describe("5. MobileModelPickerSheet real render & ChatUI/Detail/Md source contracts", () => {
  test("MobileModelPickerSheet renders PocketSheet, pinned 当前模型, honest badge, EffortMeter, >=44pt rows, and Retry button", () => {
    const RenderSheet = MobileModelPickerSheet as unknown as (props: Record<string, unknown>) => unknown;
    let retried = 0;
    const sampleData: AgentModelsResult = {
      harness: "claude",
      currentModel: "anthropic/claude-sonnet-5",
      currentThinking: "high",
      thinkingLevels: ["low", "medium", "high"],
      canSwitch: true,
      models: [
        { id: "anthropic/claude-sonnet-5", label: "Claude Sonnet 5", source: "current", contextWindow: 200_000 },
        { id: "anthropic/claude-opus-4", label: "Claude Opus 4", source: "catalog", contextWindow: 1_000_000 },
      ],
    };

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const tree = host.render(RenderSheet, {
        visible: true,
        harness: "claude",
        isOmp: false,
        isCodex: false,
        activeModelData: sampleData,
        effectiveCurrentModel: "anthropic/claude-sonnet-5",
        resolvedLookupModel: "anthropic/claude-sonnet-5",
        effectiveCurrentThinking: "high",
        thinkingLevels: ["low", "medium", "high"],
        modelLoading: false,
        modelSwitching: false,
        modelError: null,
        switchOutcome: classifyModelSwitchResponse(
          { modelId: "anthropic/claude-opus-4" },
          { status: "rejected", reason: "模型暂不可用" },
        ),
        modelFilter: "",
        ompTab: "session",
        editingRole: null,
        onFilterChange: () => {},
        onOmpTabChange: () => {},
        onEditingRoleChange: () => {},
        onSelectModel: () => {},
        onSelectThinking: () => {},
        onSelectRoleModel: () => {},
        onRetry: () => { retried += 1; },
        onRefresh: () => {},
        onDismiss: () => {},
      });

      assert.ok(findNodes(tree, (n) => n.tag === "PocketSheet").length === 1, "must render inside PocketSheet");
      const text = collectText(tree);
      assert.ok(text.includes("当前模型"), "must pin 当前模型 at top");
      assert.ok(text.includes("切换被拒绝"), "must render honest rejection verification badge");
      assert.ok(text.includes("重试"), "must render Retry button on error");
      assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text), false, "zero emojis allowed");

      // Every model/effort radio row must satisfy >= 44pt touch target
      const radios = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityRole === "radio");
      assert.ok(radios.length >= 5, "expected effort + model radio rows");
      for (const radio of radios) {
        const styleFn = radio.props.style;
        const resolved = flattenStyle(typeof styleFn === "function" ? styleFn({ pressed: false }) : styleFn);
        assert.ok(Number(resolved.minHeight) >= 44, `touch target minHeight (${resolved.minHeight}) must be >= 44pt`);
      }

      const retryBtn = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "重试")[0];
      assert.ok(retryBtn);
      (retryBtn.props.onPress as () => void)();
    }
    assert.equal(retried, 2);
  });

  test("useSmoothStreamText resets cleanly when FlashList recycles a cell to a new streamKey", () => {
    resetConsumedStreamKeysForTest();
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    let nextId = 1;
    const frames = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      frames.delete(id);
    }) as typeof cancelAnimationFrame;
    try {
      let latest = { displayedText: "", isAnimating: false };
      function Probe(props: { text: string; streaming: boolean; streamKey: string }) {
        latest = useSmoothStreamText(props.text, props.streaming, {
          animateFromStart: true,
          commitIntervalMs: 64,
          streamKey: props.streamKey,
        });
        return null;
      }
      host.reset();
      host.render(Probe as unknown as (p: Record<string, unknown>) => unknown, {
        text: "第一条正在流式输出的长消息内容测试",
        streaming: true,
        streamKey: "conv:msg-1",
      });
      host.flushEffects();
      assert.equal(latest.displayedText, "");
      assert.equal(frames.size, 1);

      // FlashList recycles the cell for a completely different completed historical message!
      host.render(Probe as unknown as (p: Record<string, unknown>) => unknown, {
        text: "历史消息 B",
        streaming: false,
        streamKey: "conv:msg-2",
      });
      host.flushEffects();
      assert.equal(latest.displayedText, "历史消息 B", "recycled cell must immediately display new streamKey text without stale length");
      assert.equal(latest.isAnimating, false);
      assert.equal(frames.size, 0, "recycling to non-streaming streamKey must cancel old rAF");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }
  });

  test("chat.tsx, md.tsx, detail.tsx, MobileCommandCard.tsx, and MobileProjectBotProxyCard.tsx satisfy all v0.3.47-beta.1 invariants", () => {
    const chatSrc = readMobileSrc("src/components/chat.tsx");
    const mdSrc = readMobileSrc("src/components/md.tsx");
    const detailSrc = readMobileSrc("src/components/detail.tsx");
    const cmdSrc = readMobileSrc("src/components/MobileCommandCard.tsx");
    const proxySrc = readMobileSrc("src/components/MobileProjectBotProxyCard.tsx");

    // chat.tsx: zero render-body setState calls in SessionChatView (transition, qSync, and anchorId live in useEffect)
    const sessionStart = chatSrc.indexOf("function SessionChatView(");
    const sessionReturn = chatSrc.indexOf("  return (\n    <MdImageContext.Provider", sessionStart);
    assert.ok(sessionStart > 0 && sessionReturn > sessionStart);
    const sessionBody = chatSrc.slice(sessionStart, sessionReturn);
    assert.match(sessionBody, /useEffect\(\(\) => \{\s*if \(transition\.stateChanged\) setSessionState/);
    assert.match(sessionBody, /useEffect\(\(\) => \{\s*if \(resolvedAnchorId !== anchorId\) setAnchorId/);
    assert.equal(/if\s*\(sessionSwitchedByPage \|\| synced\.conv/.test(sessionBody), false);
    assert.equal(/\n  if \(transition\.stateChanged\)/.test(sessionBody), false);
    assert.equal(/\n  if \(resolvedAnchorId !== anchorId\)/.test(sessionBody), false);

    // chat.tsx: SSE parity, FlashList v2 recycling, workingEffective, scroll safety
    assert.ok(chatSrc.includes('event?.kind === "session" || event?.kind === "session_event"'));
    assert.ok(chatSrc.includes('event.reason === "clear" || event.reason === "reset"'));
    assert.ok(chatSrc.includes("clearBoundaryRef"));
    assert.equal(/<PeerMessageRow\s+key=/.test(chatSrc), false, "FlashList renderItem must NOT pass manual key to PeerMessageRow");
    assert.ok(chatSrc.includes("isMobileAgentEffectivelyWorking(agent, events)"));
    assert.ok(chatSrc.includes("scrollingToBottomRef"));
    assert.equal(chatSrc.includes("view.current.y >= 120"), false, "keyboard open must not hijack scroll when !stick.current");
    assert.ok(chatSrc.includes("MOBILE_SWR_WRITE_DEBOUNCE_MS"));
    assert.ok(chatSrc.includes("终端会话已退出，旧记录已清空"), "ended-session banner must stay intact");

    // md.tsx: passes streaming prop through to MobileMermaidBlock and skips LRU cache when streaming
    assert.ok(mdSrc.includes("<MobileMermaidBlock content={content} streaming={streaming} />"));
    assert.ok(mdSrc.includes("closeStreamingMarkdown("));
    assert.ok(mdSrc.includes("if (!skipCache) lruSet("));

    // detail.tsx: MobileModelPickerSheet, decoupled Composer live summary, V3 model·effort pill, no mic redirect
    assert.ok(detailSrc.includes("<MobileModelPickerSheet"));
    assert.ok(detailSrc.includes("getComposerLiveSummary"));
    assert.ok(detailSrc.includes("workingEffective"));
    assert.ok(detailSrc.includes("v3ModelEffortLabel"));
    assert.equal(detailSrc.includes("打开小羊语音助理"), false, "misleading mic redirect to /(tabs) must be removed from V3 composer");
    assert.ok(detailSrc.includes("(!pendingSwitch.target || matchesSwitchTarget(pendingSwitch.target, agent))"));

    // MobileCommandCard: row.id recycle reset + timer cleanup
    assert.ok(cmdSrc.includes("copyTimerRef"));
    assert.ok(cmdSrc.includes("}, [row.id]);"));

    // MobileProjectBotProxyCard: keeps MobileProjectOverviewStrip export, returns null on empty, keyboard auto-collapse
    assert.ok(proxySrc.includes("export const MobileProjectOverviewStrip"));
    assert.ok(proxySrc.includes("if (projects.length === 0) return null;"));
    assert.ok(proxySrc.includes("keyboardWillShow"));
    assert.equal(proxySrc.includes("6 要素"), false);
  });
});
