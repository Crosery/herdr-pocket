/**
 * Permanent deterministic regression suite for v0.3.47-beta.1 Phase 3.5 (Track P3.5-D Mobile):
 * 1. `apps/mobile/src/lib/assistant.ts`: `isSameAssistantItem` `setupCard` equality, `upsertItem` live refresh,
 *    `applyState` invariant enforcement (only `role === "assistant"`, strict `requiresSealedSecret`), and
 *    `buildBoundedWarmSnapshot` + `hydrateWarmAssistantSnapshot` round-trip persistence.
 * 2. `apps/mobile/src/lib/mobilePluginSetupClient.ts`: real local HTTP server verifying strict allowlist payloads
 *    on `/setup/diagnose`, `/setup/prepare`, `/setup/apply`, HTTP 404 graceful fallback, and HTTP 409 conflict error.
 * 3. Real compiled interactive rendering (`createInteractiveReactHost`) of `MobilePluginSetupCard` across Light & Dark:
 *    - ZERO automatic network side effects on mount/render across all 4 actions
 *    - `sealed_secret`: `secureTextEntry` input -> `/v1/assistant/plugins/:id/config` -> input wipe, zero plaintext leak
 *    - `review`: current-viewer `/setup/prepare` -> explicit checkboxes -> `/setup/apply` -> HTTP 409 regenerate banner
 *    - `local_runtime` & `open_details`: manual `/setup/diagnose` + `router.push("/assistant-config/plugins?tab=plugins&plugin=...")`
 *    - Brand purity (zero forbidden words), zero emojis, zero raw `/v1/assistant/` strings in rendered output.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItem } from "../../../packages/protocol/src/index.ts";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
  nodeHttp,
  type NodeHttpResLike,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_PHASE35_MOB_SETUP_CARD_HOST__";
const ASYNC_KEY = "__HP_PHASE35_MOB_SETUP_CARD_ASYNC__";
const ROUTER_LOG_KEY = "__HP_PHASE35_MOB_SETUP_CARD_ROUTER__";
const host = createInteractiveReactHost();
const asyncStore = new Map<string, string>();
const routerLog: Array<{ method: string; target: unknown }> = [];

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ASYNC_KEY] = asyncStore;
g[ROUTER_LOG_KEY] = routerLog;

installMobileTsxHooks({
  namespace: "hp-phase35-mob-setup-card",
  transpileTs: true,
  stripBinaryRequires: true,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-phase35-mob-setup-card:pocket-native", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null; export const PocketAnimatedImageView = null;",
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export default { Platform, View, Pressable, TextInput, Text, StyleSheet, Dimensions };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-safe-area-context": `
      export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "expo-router": `
      export const router = {
        push(t) { globalThis.${ROUTER_LOG_KEY}.push({ method: "push", target: t }); },
        replace(t) { globalThis.${ROUTER_LOG_KEY}.push({ method: "replace", target: t }); },
        back() { globalThis.${ROUTER_LOG_KEY}.push({ method: "back", target: null }); },
        navigate(t) { globalThis.${ROUTER_LOG_KEY}.push({ method: "navigate", target: t }); },
        canGoBack() { return true; },
        setParams() {},
      };
      export function useFocusEffect() {}
      export function useIsFocused() { return true; }
      export function useLocalSearchParams() { return {}; }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${ASYNC_KEY}.get(k) ?? null; },
        async setItem(k, v) { globalThis.${ASYNC_KEY}.set(k, String(v)); },
        async removeItem(k) { globalThis.${ASYNC_KEY}.delete(k); },
      };
    `,
    "expo-secure-store": `
      export async function getItemAsync() { return "tok-demo"; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
    "expo-constants": `export default { expoConfig: { version: "0.3.47-beta.1" }, nativeAppVersion: "0.3.47-beta.1" };`,
    "expo-crypto": `
      export async function getRandomBytesAsync(n) { return new Uint8Array(n); }
      export async function digestStringAsync() { return "0".repeat(64); }
      export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };
    `,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "./pocket": `
      import { createElement } from "react";
      export function PocketButton(props) {
        return createElement(
          "Pressable",
          {
            accessibilityRole: "button",
            accessibilityLabel: props.a11y ?? (typeof props.children === "string" ? props.children : undefined),
            disabled: props.disabled,
            onPress: props.onPress,
          },
          createElement("Text", null, props.children),
        );
      }
    `,
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { useSettings } = await import("../src/lib/store.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const clientMod = await import("../src/lib/mobilePluginSetupClient.ts");
const { MobilePluginSetupCard, formatMobilePluginSetupVerificationBadge } = await import(
  "../src/components/MobilePluginSetupCard.tsx"
);

type PluginSetupCard = import("../src/lib/mobilePluginSetupClient.ts").PluginSetupCard;

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;

interface RecordedReq {
  method: string;
  url: string;
  body: unknown;
}

interface StreamReqLike {
  method?: string;
  url?: string;
  on(event: "data", cb: (chunk: Uint8Array | string) => void): void;
  on(event: "end", cb: () => void): void;
}

const utf8Decoder = new TextDecoder();

async function startLocalServer(
  handler: (req: RecordedReq, res: NodeHttpResLike) => void,
): Promise<{ baseUrl: string; requests: RecordedReq[]; close: () => Promise<void> }> {
  const requests: RecordedReq[] = [];
  const server = nodeHttp.createServer((rawReq, res) => {
    const req = rawReq as unknown as StreamReqLike;
    const parts: string[] = [];
    req.on("data", (chunk) => {
      parts.push(typeof chunk === "string" ? chunk : utf8Decoder.decode(chunk, { stream: true }));
    });
    req.on("end", () => {
      const raw = parts.join("");
      let body: unknown = null;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const rec: RecordedReq = { method: req.method ?? "GET", url: req.url ?? "/", body };
      requests.push(rec);
      handler(rec, res);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

function findPressableIn(node: RenderedNode | undefined): RenderedNode | undefined {
  return node ? findNodes([node], (n) => n.tag === "Pressable")[0] : undefined;
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

type CardOverrides = Omit<Partial<PluginSetupCard>, "action" | "requiresSealedSecret"> & {
  action?: PluginSetupCard["action"];
};

function makeCard(overrides: CardOverrides = {}): PluginSetupCard {
  const action = overrides.action ?? "review";
  const base = {
    kind: "plugin_setup" as const,
    pluginId: overrides.pluginId ?? (action === "local_runtime" ? "computer-use" : "image-gen"),
    title: overrides.title ?? "AI 生图扩展设置",
    summary: overrides.summary ?? "点击查看设置步骤，按需确认后即可启用。",
    mayIncurCost: overrides.mayIncurCost ?? false,
    verificationLevel: overrides.verificationLevel ?? "unverified",
    goal: overrides.goal ?? "configure_and_enable",
  };
  return action === "sealed_secret"
    ? { ...base, action: "sealed_secret", requiresSealedSecret: true }
    : { ...base, action, requiresSealedSecret: false };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 20));
}

describe("v0.3.47-beta.1 Phase 3.5 Track D (Mobile): MobilePluginSetupCard & Client", () => {
  test("1. isSameAssistantItem, upsertItem, applyState, and warm snapshot preserve setupCard accurately", async () => {
    const cardA = makeCard({ action: "sealed_secret", mayIncurCost: true });
    const cardB = makeCard({ action: "sealed_secret", verificationLevel: "static_config" });

    const itemA = {
      id: "mob-asst-1",
      ts: 1_796_400_100_000,
      role: "assistant",
      text: "请在下方卡片填写密钥。",
      setupCard: cardA,
    } as AssistantItem & { setupCard?: PluginSetupCard };
    const itemSame = { ...itemA, setupCard: { ...cardA } };
    const itemDiffCard = { ...itemA, setupCard: cardB };
    const itemNoCard = { id: itemA.id, ts: itemA.ts, role: itemA.role, text: itemA.text } as AssistantItem;

    assert.equal(assistantMod.isSameAssistantItem(itemA, itemSame), true);
    assert.equal(assistantMod.isSameAssistantItem(itemA, itemDiffCard), false);
    assert.equal(assistantMod.isSameAssistantItem(itemA, itemNoCard), false);

    // User role, invariant violation, or extra untrusted keys must be rejected & stripped
    const userBad = { ...itemA, id: "mob-user-1", role: "user" as const };
    assert.equal(clientMod.readMobilePluginSetupCard(userBad), undefined);
    const badInvariant: { role?: unknown; setupCard?: unknown } = {
      role: "assistant",
      setupCard: { ...cardA, requiresSealedSecret: false },
    };
    assert.equal(clientMod.readMobilePluginSetupCard(badInvariant), undefined);
    const extraKeyBad = { ...itemA, setupCard: { ...cardA, planId: "evil-plan" } } as unknown as AssistantItem;
    assert.equal(clientMod.readMobilePluginSetupCard(extraKeyBad), undefined);
    assert.equal("setupCard" in clientMod.normalizeAssistantItemSetupCard(extraKeyBad), false);

    const prevServer = useSettings.getState().server;
    useSettings.setState({ server: "https://pocket.example.com" });
    asyncStore.clear();
    try {
      assistantMod.resetAssistantThreadFences("reset-clear");
      assistantMod.applyAssistantState({
        items: [itemA, userBad],
        busy: false,
        ready: true,
        voice: false,
        reminders: [],
      });
      assert.deepEqual(
        clientMod.readMobilePluginSetupCard(assistantMod.useAssistant.getState().items.find((x) => x.id === "mob-asst-1")),
        cardA,
      );
      assert.equal(
        clientMod.readMobilePluginSetupCard(assistantMod.useAssistant.getState().items.find((x) => x.id === "mob-user-1")),
        undefined,
      );

      // Live upsert updating ONLY setupCard MUST mutate store state
      assistantMod.upsertItem(itemDiffCard);
      const afterUpsert = assistantMod.useAssistant.getState().items.find((x) => x.id === "mob-asst-1");
      assert.deepEqual(clientMod.readMobilePluginSetupCard(afterUpsert), cardB);

      // Warm snapshot serialization & cold-start hydration preserve setupCard
      const snap = assistantMod.buildBoundedWarmSnapshot([itemDiffCard]);
      assert.equal(snap.items.length, 1);
      assert.deepEqual(clientMod.readMobilePluginSetupCard(snap.items[0]), cardB);

      asyncStore.set("hp:assistant:warm:v1:https://pocket.example.com", snap.json);
      assistantMod.resetAssistantThreadFences("server-switch");
      const hydrated = await assistantMod.hydrateWarmAssistantSnapshot();
      assert.equal(hydrated, true);
      assert.deepEqual(
        clientMod.readMobilePluginSetupCard(assistantMod.useAssistant.getState().items[0]),
        cardB,
      );
    } finally {
      assistantMod.resetAssistantThreadFences("reset-clear");
      useSettings.setState({ server: prevServer });
      asyncStore.clear();
    }
  });

  test("2. mobilePluginSetupClient enforces strict allowlist, 404 fallback, and 409 conflict over real HTTP", async () => {
    let mode: "ok" | "not_found" | "conflict" = "ok";
    const srv = await startLocalServer((req, res) => {
      if (mode === "not_found") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "not_found", message: "Not found" }));
        return;
      }
      if (req.url === "/v1/assistant/plugins/image-gen/setup/diagnose") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            pluginId: "image-gen",
            readiness: "ready",
            verificationLevel: "local_ready",
            checkedAt: Date.now(),
            enabled: true,
            configSource: "assistant",
            missingRequired: [],
            optionalEnhancements: [],
            canReuseAssistant: true,
            needsHumanSecret: false,
            needsLocalRuntime: false,
            summary: "状态正常",
          }),
        );
        return;
      }
      if (req.url === "/v1/assistant/plugins/image-gen/setup/prepare") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            planId: "mob_plan_1",
            planRev: 1,
            expiresAt: Date.now() + 60_000,
            canAutoApply: true,
            steps: [{ id: "inherit", kind: "inherit_assistant", title: "复用主模型", safeAuto: true, requiresHuman: false }],
          }),
        );
        return;
      }
      if (req.url === "/v1/assistant/plugins/image-gen/setup/apply") {
        if (mode === "conflict") {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "plan_conflict", message: "方案已过期" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            changed: true,
            pluginId: "image-gen",
            enabled: true,
            appliedStepIds: ["inherit"],
            summary: "已应用",
            diagnosis: {
              pluginId: "image-gen",
              readiness: "ready",
              verificationLevel: "live_verified",
              checkedAt: Date.now(),
              enabled: true,
              configSource: "assistant",
              missingRequired: [],
              optionalEnhancements: [],
              canReuseAssistant: true,
              needsHumanSecret: false,
              needsLocalRuntime: false,
              summary: "已联网验证",
            },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const diag = await clientMod.diagnoseMobilePluginSetup("image-gen", {
        serverOverride: srv.baseUrl,
        tokenOverride: "tok-test",
        deviceId: "host-1",
      });
      assert.equal(diag.verificationLevel, "local_ready");
      assert.deepEqual(srv.requests[0]!.body, { deviceId: "host-1" });

      const plan = await clientMod.prepareMobilePluginSetup("image-gen", {
        serverOverride: srv.baseUrl,
        tokenOverride: "tok-test",
        goal: "configure_and_enable",
        includeLiveProbe: true,
      });
      assert.equal(plan.planId, "mob_plan_1");
      assert.deepEqual(srv.requests[1]!.body, { goal: "configure_and_enable", includeLiveProbe: true });

      const applied = await clientMod.applyMobilePluginSetup(
        "image-gen",
        {
          planId: "mob_plan_1",
          planRev: 1,
          requestId: "req_1",
          confirmStepIds: ["inherit", "inherit", "bad id!", "s2", "s3", "s4"],
        },
        { serverOverride: srv.baseUrl, tokenOverride: "tok-test" },
      );
      assert.equal(applied.ok, true);
      assert.deepEqual((srv.requests[2]!.body as Record<string, unknown>).confirmStepIds, ["inherit", "s2", "s3"]);

      mode = "conflict";
      await assert.rejects(
        () =>
          clientMod.applyMobilePluginSetup(
            "image-gen",
            { planId: "mob_plan_1", planRev: 1, requestId: "req_2", confirmStepIds: ["inherit"] },
            { serverOverride: srv.baseUrl, tokenOverride: "tok-test" },
          ),
        (err: unknown) => err instanceof clientMod.MobilePluginSetupConflictError && err.httpStatus === 409,
      );

      mode = "not_found";
      const fallbackDiag = await clientMod.diagnoseMobilePluginSetup("image-gen", {
        serverOverride: srv.baseUrl,
        tokenOverride: "tok-test",
      });
      assert.equal(fallbackDiag.legacyFallback, true);
    } finally {
      await srv.close();
    }
  });

  test("3. MobilePluginSetupCard interactive flows (Light & Dark): 0 auto calls, sealed_secret, review, diagnose, navigation", async () => {
    const secretSentinel = "mob-sealed-secret-43210";
    let applyConflict = false;
    const srv = await startLocalServer((req, res) => {
      if (req.url === "/v1/assistant/plugins/image-gen/config") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            config: { values: {}, secrets: { apiKey: { set: true, hint: "3210" } } },
            health: { ok: true, state: "ready", message: "参数已保存", verificationLevel: "static_config" },
          }),
        );
        return;
      }
      if (req.url === "/v1/assistant/plugins/image-gen/setup/prepare") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            planId: "mob_rev_plan_1",
            planRev: 3,
            expiresAt: Date.now() + 60_000,
            canAutoApply: true,
            steps: [
              { id: "inherit", kind: "inherit_assistant", title: "复用小羊主模型", safeAuto: true, requiresHuman: false },
              { id: "enable", kind: "enable_plugin", title: "启用 AI 生图", safeAuto: false, requiresHuman: true },
              { id: "probe", kind: "live_probe", title: "联网探测", safeAuto: false, requiresHuman: true, mayIncurCost: true },
            ],
          }),
        );
        return;
      }
      if (req.url === "/v1/assistant/plugins/image-gen/setup/apply") {
        if (applyConflict) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "plan_conflict", message: "方案已过期" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            changed: true,
            pluginId: "image-gen",
            enabled: true,
            appliedStepIds: ["inherit", "enable"],
            summary: "扩展已完成设置并联网验证",
            diagnosis: {
              pluginId: "image-gen",
              readiness: "ready",
              verificationLevel: "live_verified",
              checkedAt: Date.now(),
              enabled: true,
              configSource: "assistant",
              missingRequired: [],
              optionalEnhancements: [],
              canReuseAssistant: true,
              needsHumanSecret: false,
              needsLocalRuntime: false,
              summary: "已联网验证",
            },
          }),
        );
        return;
      }
      if (req.url === "/v1/assistant/plugins/computer-use/setup/diagnose") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            pluginId: "computer-use",
            readiness: "ready",
            verificationLevel: "local_ready",
            checkedAt: Date.now(),
            enabled: true,
            configSource: "local_runtime",
            missingRequired: [],
            optionalEnhancements: [],
            canReuseAssistant: false,
            needsHumanSecret: false,
            needsLocalRuntime: false,
            summary: "桌面操控运行时就绪",
          }),
        );
        return;
      }
      if (req.url === "/v1/assistant") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: [], busy: false, ready: true, voice: false, reminders: [] }));
        return;
      }
      res.writeHead(404).end();
    });

    const prevServer = useSettings.getState().server;
    useSettings.setState({ server: srv.baseUrl });
    routerLog.length = 0;

    try {
      assert.deepEqual(formatMobilePluginSetupVerificationBadge("live_verified"), { label: "已联网验证", tone: "mint" });
      assert.deepEqual(formatMobilePluginSetupVerificationBadge("local_ready"), { label: "本地可用", tone: "sky" });
      assert.deepEqual(formatMobilePluginSetupVerificationBadge("static_config"), { label: "参数已填 · 未联网验证", tone: "neutral" });
      assert.deepEqual(formatMobilePluginSetupVerificationBadge("unverified"), { label: "尚未验证", tone: "neutral" });

      // Light & Dark mount test: ZERO automatic network requests across all 4 actions
      for (const dark of [false, true]) {
        host.setDark(dark);
        const palette = makePalette(dark);
        for (const action of ["sealed_secret", "review", "local_runtime", "open_details"] as const) {
          host.reset();
          const tree = host.render(MobilePluginSetupCard, {
            card: makeCard({ action, mayIncurCost: action === "sealed_secret" }),
            palette,
            serverConnected: true,
            apiOptions: { serverOverride: srv.baseUrl, tokenOverride: "tok-test" },
          });
          await flushMicrotasks();
          const text = collectText(tree);
          assert.equal(srv.requests.length, 0, `dark=${dark} action=${action} must not issue automatic HTTP calls`);
          assert.equal(EMOJI_RE.test(text), false);
          assert.equal(FORBIDDEN_RE.test(text), false);
          assert.equal(text.includes("/v1/assistant/"), false);
        }
      }

      // Interactive Flow A: sealed_secret
      host.reset();
      host.setDark(false);
      const sealedProps = {
        card: makeCard({ action: "sealed_secret", mayIncurCost: true, verificationLevel: "unverified" }),
        palette: makePalette(false),
        serverConnected: true,
        apiOptions: { serverOverride: srv.baseUrl, tokenOverride: "tok-test" },
      };
      let tree = host.render(MobilePluginSetupCard, sealedProps);
      assert.match(collectText(tree), /可能产生模型调用费用/);
      const openSecretBtn = findPressableIn(findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-open-secret-btn")[0]);
      assert.ok(openSecretBtn);
      (openSecretBtn.props.onPress as () => void)();
      tree = host.render(MobilePluginSetupCard, sealedProps);

      const secretInput = findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-secret-input")[0];
      assert.ok(secretInput);
      assert.equal(secretInput.props.secureTextEntry, true);
      (secretInput.props.onChangeText as (v: string) => void)(secretSentinel);
      tree = host.render(MobilePluginSetupCard, sealedProps);

      const saveBtn = findPressableIn(findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-secret-save-btn")[0]);
      assert.ok(saveBtn);
      (saveBtn.props.onPress as () => void)();
      await waitUntil(() => {
        tree = host.render(MobilePluginSetupCard, sealedProps);
        return findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-secret-saved").length > 0;
      }, "mobile sealed secret saved");

      assert.equal(srv.requests.length, 1);
      assert.equal(srv.requests[0]!.url, "/v1/assistant/plugins/image-gen/config");
      assert.deepEqual(srv.requests[0]!.body, { secrets: { apiKey: secretSentinel } });
      const sealedText = collectText(tree);
      assert.equal(sealedText.includes(secretSentinel), false, "plaintext secret must never appear in rendered text");
      assert.match(sealedText, /已密封保存/);
      assert.match(sealedText, /参数已填 · 未联网验证/);

      // Interactive Flow B: review (Dark mode)
      host.reset();
      host.setDark(true);
      const reviewProps = {
        card: makeCard({ action: "review", goal: "configure_and_enable", verificationLevel: "unverified" }),
        palette: makePalette(true),
        serverConnected: true,
        apiOptions: { serverOverride: srv.baseUrl, tokenOverride: "tok-test" },
      };
      tree = host.render(MobilePluginSetupCard, reviewProps);
      const prepBtn = findPressableIn(findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-prepare-btn")[0]);
      assert.ok(prepBtn);
      (prepBtn.props.onPress as () => void)();
      await waitUntil(() => {
        tree = host.render(MobilePluginSetupCard, reviewProps);
        return findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-plan").length > 0;
      }, "mobile prepare plan rendered");

      const inheritCheck = findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-step-check-inherit")[0];
      const enableCheck = findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-step-check-enable")[0];
      const probeCheck = findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-step-check-probe")[0];
      assert.equal((inheritCheck?.props.accessibilityState as { checked?: boolean })?.checked, true);
      assert.equal((enableCheck?.props.accessibilityState as { checked?: boolean })?.checked, false);
      assert.equal((probeCheck?.props.accessibilityState as { checked?: boolean })?.checked, false);

      // Tap enable checkbox -> tap apply
      (enableCheck!.props.onPress as () => void)();
      tree = host.render(MobilePluginSetupCard, reviewProps);
      const applyBtn = findPressableIn(findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-apply-btn")[0]);
      assert.ok(applyBtn);
      (applyBtn.props.onPress as () => void)();
      await waitUntil(() => {
        tree = host.render(MobilePluginSetupCard, reviewProps);
        return findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-apply-summary").length > 0;
      }, "mobile apply summary rendered");

      const applyReq = srv.requests.find((r) => r.url === "/v1/assistant/plugins/image-gen/setup/apply");
      assert.ok(applyReq);
      assert.deepEqual((applyReq.body as Record<string, unknown>).confirmStepIds, ["inherit", "enable"]);
      assert.match(collectText(tree), /扩展已完成设置并联网验证/);
      assert.match(collectText(tree), /已联网验证/);

      // Conflict 409 path
      applyConflict = true;
      (applyBtn.props.onPress as () => void)();
      await waitUntil(() => {
        tree = host.render(MobilePluginSetupCard, reviewProps);
        return findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-expired-banner").length > 0;
      }, "mobile 409 conflict banner rendered");
      assert.ok(findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-regenerate-btn")[0]);

      // Interactive Flow C: local_runtime diagnose + router navigation
      host.reset();
      const rtProps = {
        card: makeCard({ pluginId: "computer-use", action: "local_runtime", verificationLevel: "unverified" }),
        palette: makePalette(false),
        serverConnected: true,
        apiOptions: { serverOverride: srv.baseUrl, tokenOverride: "tok-test" },
      };
      tree = host.render(MobilePluginSetupCard, rtProps);
      const diagBtn = findPressableIn(findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-diagnose-btn")[0]);
      assert.ok(diagBtn);
      (diagBtn.props.onPress as () => void)();
      await waitUntil(() => {
        tree = host.render(MobilePluginSetupCard, rtProps);
        return findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-diagnosis").length > 0;
      }, "mobile diagnosis rendered");
      assert.match(collectText(tree), /桌面操控运行时就绪/);
      assert.match(collectText(tree), /本地可用/);

      const detailsBtn = findPressableIn(findNodes(tree, (n) => n.props?.testID === "mobile-plugin-setup-open-details-btn")[0]);
      assert.ok(detailsBtn);
      (detailsBtn.props.onPress as () => void)();
      assert.deepEqual(routerLog, [{ method: "push", target: "/assistant-config/plugins?tab=plugins&plugin=computer-use" }]);
    } finally {
      useSettings.setState({ server: prevServer });
      await srv.close();
    }
  });
});
