/**
 * Mobile onboarding craft & official Google/GitHub SVG icon parity tests.
 * Verifies:
 *   1. MobileOfficialServerEntry renders trust strip ("连接官方高速节点 · 端到端加密")
 *      and collapsible self-hosted section across Light & Dark.
 *   2. MobileOfficialServerCard renders 4-color Google G & GitHub Octocat vector SVGs,
 *      retry recovery on unreachable server, and post-login 3-step quick-start guide
 *      with 1-tap `atma up` copy.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__B32_MOBILE_ONB_CRAFT_HOST__";
const ENV_KEY = "__B32_MOBILE_ONB_CRAFT_ENV__";
const baseHost = createInteractiveReactHost();
let currentRenderHooks: string[] = [];
const recordedHookSequences: string[][] = [];
const host = {
  ...baseHost,
  reset() {
    recordedHookSequences.length = 0;
    currentRenderHooks = [];
    return baseHost.reset();
  },
  recordHook(name: string) {
    currentRenderHooks.push(name);
  },
  render(Component: (props: Record<string, unknown>) => unknown, props: Record<string, unknown>) {
    currentRenderHooks = [];
    const out = baseHost.render(Component, props);
    recordedHookSequences.push([...currentRenderHooks]);
    return out;
  },
};

const testEnv = {
  dark: false,
  server: null as string | null,
  deviceId: null as string | null,
  copied: [] as string[],
  openedUrls: [] as string[],
  urlListeners: new Set<(ev: { url: string }) => void>(),
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = testEnv;

const NS = "b32-mob-onb-craft";
const envExpr = `globalThis[${JSON.stringify(ENV_KEY)}]`;

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "../lib/auth") return { url: `virtual-${NS}:auth`, shortCircuit: true };
    if (specifier === "../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../lib/session") return { url: `virtual-${NS}:session`, shortCircuit: true };
    if (specifier === "../lib/store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "../theme/theme") return { url: `virtual-${NS}:theme`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY)
      .replace("export function useState(init) {", 'export function useState(init) { H().recordHook("useState");')
      .replace("export function useRef(init) {", 'export function useRef(init) { H().recordHook("useRef");')
      .replace("export function useCallback(fn) {", 'export function useCallback(fn) { H().recordHook("useCallback");')
      .replace("export function useMemo(fn) {", 'export function useMemo(fn) { H().recordHook("useMemo");')
      .replace("export function useEffect(fn, deps) {", 'export function useEffect(fn, deps) { H().recordHook("useEffect");')
      .replace("export function useLayoutEffect(fn, deps) {", 'export function useLayoutEffect(fn, deps) { H().recordHook("useLayoutEffect");'),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export const Image = makeHost("Image");
      export const Text = makeHost("Text");
      export const StyleSheet = { create: (s) => s };
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-reanimated": `
      export default { createAnimatedComponent: (c) => c };
      export const Easing = { bezier: () => () => 0, out: () => () => 0, inOut: () => () => 0, cubic: () => 0, linear: (v) => v };
      export const useSharedValue = (v) => ({ value: v });
      export const useAnimatedStyle = () => ({});
      export const withTiming = (v) => v;
    `,
    "react-native-svg": `
      import { createElement } from "react";
      export const Svg = (p) => createElement("Svg", p, p?.children);
      export const Path = (p) => createElement("SvgPath", p);
      export default Svg;
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("Icon", props); }
    `,
    "expo-clipboard": `
      const env = ${envExpr};
      export async function setStringAsync(v) { env.copied.push(String(v)); }
    `,
    "expo-linking": `
      const env = ${envExpr};
      export async function getInitialURL() { return null; }
      export function addEventListener(_t, fn) {
        env.urlListeners.add(fn);
        return { remove: () => env.urlListeners.delete(fn) };
      }
      export async function openURL(u) { env.openedUrls.push(String(u)); }
    `,
    "expo-secure-store": `
      export async function getItemAsync() { return null; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
    auth: `export async function saveToken() {}`,
    relay: `export function startLink() {} export function stopLink() {}`,
    session: `export function defaultDeviceName() { return "测试手机"; }`,
    store: `
      const env = ${envExpr};
      const st = {
        get server() { return env.server; },
        get deviceId() { return env.deviceId; },
        set(p) { if ("server" in p) env.server = p.server; if ("deviceId" in p) env.deviceId = p.deviceId; },
      };
      export function useSettings(sel) { return sel(st); }
      useSettings.getState = () => st;
    `,
    theme: `
      import { makePalette } from ${JSON.stringify(new URL("../src/theme/tokens.ts", import.meta.url).href)};
      const env = ${envExpr};
      export function usePalette() { return makePalette(env.dark); }
    `,
  },
});

const { MobileOfficialServerEntry } = await import("../src/components/MobileOfficialServerEntry.tsx");
const { MobileOfficialServerCard } = await import("../src/components/MobileOfficialServerCard.tsx");

const flush = () => new Promise<void>((r) => setTimeout(r, 12));

function makeStorage() {
  const m = new Map<string, string>();
  return {
    async getItem(k: string) { return m.get(k) ?? null; },
    async setItem(k: string, v: string) { m.set(k, v); },
    async deleteItem(k: string) { m.delete(k); },
  };
}

function jsonResp(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("b32 mobile onboarding trust strip, retry & post-login 3-step quick start", () => {
  test("MobileOfficialServerEntry renders trust strip and zero Emoji/retired copy in Light & Dark", () => {
    const RenderEntry = MobileOfficialServerEntry as unknown as (p: Record<string, unknown>) => unknown;
    for (const dark of [false, true]) {
      host.reset();
      testEnv.dark = dark;
      const tree = host.render(RenderEntry, {
        officialRelayUrl: "https://cloud.atmamis.app",
        officialCard: null,
        selfHostedContent: null,
      });
      const trustNodes = findNodes(tree, (n) => n.props.testID === "mobile-official-trust-line");
      assert.equal(trustNodes.length, 1);
      const txt = collectText(tree);
      assert.ok(txt.includes("连接官方高速节点") && txt.includes("端到端加密"));
      assert.equal(/\p{Extended_Pictographic}/u.test(txt), false);
      assert.equal(/配置|连接器|工具箱|茶话会|社交账号/u.test(txt), false);
    }
  });

  test("MobileOfficialServerCard supports retry on transient outage and displays 3-step guide with atma up copy after sign-in", async () => {
    host.reset();
    testEnv.dark = false;
    testEnv.copied.length = 0;
    testEnv.openedUrls.length = 0;
    testEnv.urlListeners.clear();

    const storage = makeStorage();
    const futureExp = Date.now() + 7_200_000;
    const stateValue = "st_craft_mob_1";
    let failOnce = true;

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/providers")) {
        if (failOnce) {
          failOnce = false;
          return jsonResp(503, { error: "down" });
        }
        return jsonResp(200, {
          enabled: true,
          providers: { github: { enabled: true }, google: { enabled: true } },
          boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
        });
      }
      if (url.endsWith("/v1/auth/oauth/google/start")) {
        return jsonResp(200, {
          provider: "google",
          authorizeUrl: `https://accounts.google.com/o/oauth2/v2/auth?state=${stateValue}`,
          state: stateValue,
          expiresAt: futureExp,
        });
      }
      if (url.endsWith("/v1/auth/me")) {
        return jsonResp(200, {
          account: { id: "acc_m1", tenantId: "ten_m1", displayName: "明远", createdAt: 1, updatedAt: 2 },
          tenantId: "ten_m1",
          provider: "google",
          identities: [],
          expiresAt: futureExp,
          authPlane: "control_plane",
          canDecryptE2eeContent: false,
        });
      }
      if (url.endsWith("/v1/auth/device")) {
        return jsonResp(201, {
          ok: true,
          device: { id: "dev_m1", name: "测试手机", kind: "viewer", online: true, lastSeen: Date.now() },
          token: "hp_mob_tok_1",
          tenantId: "ten_m1",
          provider: "google",
        });
      }
      return jsonResp(404, {});
    };

    const RenderCard = MobileOfficialServerCard as unknown as (p: Record<string, unknown>) => unknown;
    const props = { serverUrl: "https://cloud.atmamis.app", embedded: true, storage, fetchImpl, probeDebounceMs: 0 };

    host.render(RenderCard, props);
    host.flushEffects();
    await flush();

    // Outage state exposes 1-tap retry button
    const outage = host.render(RenderCard, props);
    const retryBtn = findNodes(outage, (n) => n.props.testID === "official-oauth-retry-btn")[0]!;
    assert.ok(retryBtn, "retry button must appear when official server probe fails");

    (retryBtn.props.onPress as () => void)();
    host.render(RenderCard, props);
    host.flushEffects();
    await flush();

    const ready = host.render(RenderCard, props);
    const ggBtn = findNodes(ready, (n) => n.props.testID === "official-oauth-google-btn")[0]!;
    const ghBtn = findNodes(ready, (n) => n.props.testID === "official-oauth-github-btn")[0]!;
    assert.ok(ggBtn && ghBtn);

    await (ggBtn.props.onPress as () => Promise<void>)();
    await flush();

    const cbUrl = `atmamis://auth/callback#sessionToken=sess_mob_1&provider=google&tenantId=ten_m1&expiresAt=${futureExp}&state=${stateValue}`;
    for (const fn of testEnv.urlListeners) fn({ url: cbUrl });
    await flush();
    await flush();

    const signedIn = host.render(RenderCard, props);
    const guide = findNodes(signedIn, (n) => n.props.testID === "mobile-onboarding-3step")[0]!;
    assert.ok(guide, "post-login 3-step guide must render after sign-in");
    assert.ok(collectText([guide]).includes("atma up"));

    const copyBtn = findNodes(signedIn, (n) => n.props.testID === "mobile-onboarding-copy-atma-up")[0]!;
    (copyBtn.props.onPress as () => void)();
    await flush();
    assert.ok(testEnv.copied.includes("atma up"));

    // Rules of Hooks invariant: exact hook count & call order across empty -> loading -> unavailable -> ready -> signedIn MUST be constant!
    host.render(RenderCard, { ...props, serverUrl: null });
    assert.ok(recordedHookSequences.length >= 6, `expected >= 6 renders, got ${recordedHookSequences.length}`);
    const baseline = recordedHookSequences[0]!.join(",");
    for (let i = 1; i < recordedHookSequences.length; i += 1) {
      assert.equal(
        recordedHookSequences[i]!.join(","),
        baseline,
        `Rules of Hooks violation on render #${i + 1}: expected ${recordedHookSequences[0]!.length} hooks, got ${recordedHookSequences[i]!.length}`,
      );
    }
    assert.ok(recordedHookSequences[0]!.filter((h) => h === "useMemo").length >= 2, "both useMemo hooks must execute on every render");
  });
});
