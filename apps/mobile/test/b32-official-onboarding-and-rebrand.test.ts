import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

const HOST_KEY = "__B32_OFFICIAL_ONBOARDING_HOST__";
const ENV_KEY = "__B32_OFFICIAL_ONBOARDING_ENV__";
const host = createInteractiveReactHost();

type TestEnv = {
  dark: boolean;
  server: string | null;
  deviceId: string | null;
  openedUrls: string[];
  savedTokens: string[];
  startedLinks: Array<{ server: string; token: string }>;
  stoppedLinks: number;
  urlListeners: Set<(ev: { url: string }) => void>;
};

const testEnv: TestEnv = {
  dark: false,
  server: null,
  deviceId: null,
  openedUrls: [],
  savedTokens: [],
  startedLinks: [],
  stoppedLinks: 0,
  urlListeners: new Set(),
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = testEnv;

const NS = "b32-official-onb";
const envExpr = `globalThis[${JSON.stringify(ENV_KEY)}]`;

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "./pocket" || specifier === "../pocket") return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "./ui") return { url: `virtual-${NS}:ui`, shortCircuit: true };
    if (specifier === "../lib/auth") return { url: `virtual-${NS}:auth`, shortCircuit: true };
    if (specifier === "../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../lib/session") return { url: `virtual-${NS}:session`, shortCircuit: true };
    if (specifier === "../lib/store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") {
      return { url: `virtual-${NS}:theme`, shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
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
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("Icon", props); }
    `,
    "expo-clipboard": `
      export async function setStringAsync() {}
    `,
    "expo-linking": `
      const env = ${envExpr};
      export async function getInitialURL() { return null; }
      export function addEventListener(_type, fn) {
        env.urlListeners.add(fn);
        return { remove: () => env.urlListeners.delete(fn) };
      }
      export async function openURL(url) { env.openedUrls.push(String(url)); }
    `,
    "expo-secure-store": `
      export async function getItemAsync() { return null; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
    pocket: `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
    `,
    ui: `
      import { createElement } from "react";
      export function Card(props) { return createElement("Card", props, props?.children); }
    `,
    auth: `
      const env = ${envExpr};
      export async function saveToken(tok) { env.savedTokens.push(String(tok)); }
    `,
    relay: `
      const env = ${envExpr};
      export function startLink(server, token) { env.startedLinks.push({ server, token }); }
      export function stopLink() { env.stoppedLinks += 1; }
    `,
    session: `
      export function defaultDeviceName() { return "测试手机"; }
    `,
    store: `
      const env = ${envExpr};
      const storeState = {
        get server() { return env.server; },
        get deviceId() { return env.deviceId; },
        set(patch) {
          if ("server" in patch) env.server = patch.server;
          if ("deviceId" in patch) env.deviceId = patch.deviceId;
        },
      };
      export function useSettings(sel) { return sel(storeState); }
      useSettings.getState = () => storeState;
    `,
    theme: `
      import { makePalette } from ${JSON.stringify(new URL("../src/theme/tokens.ts", import.meta.url).href)};
      const env = ${envExpr};
      export function usePalette() { return makePalette(env.dark); }
    `,
  },
});

const { OFFICIAL_RELAY_DISPLAY_NAME, OFFICIAL_RELAY_REGION_BADGE } = await import("@herdr-pocket/protocol");
const { getMobileOfficialRelayUrl, isUsingMobileOfficialRelay } = await import("../src/lib/mobileOfficialRelay.ts");
const { MobileOfficialServerCard } = await import("../src/components/MobileOfficialServerCard.tsx");
const { MobileOfficialServerEntry } = await import("../src/components/MobileOfficialServerEntry.tsx");
const { MobileOfficialServerSwitchCard } = await import("../src/components/MobileOfficialServerSwitchCard.tsx");

const flush = () => new Promise<void>((r) => setTimeout(r, 12));

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    async getItem(k: string) { return map.get(k) ?? null; },
    async setItem(k: string, v: string) { map.set(k, v); },
    async deleteItem(k: string) { map.delete(k); },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("b32 mobile official onboarding, already-bound 1-tap switch & Atmamis native brand plugin", () => {
  test("withAtmamisBrand Expo plugin enforces iOS CFBundleDisplayName, Android app_name, and dual atmamis+herdrpocket schemes", async () => {
    const pluginMod = (await import(new URL("../plugins/withAtmamisBrand.js", import.meta.url).href)) as {
      default?: {
        applyAtmamisIosPlist: (p: Record<string, unknown>) => { CFBundleDisplayName: string; CFBundleURLTypes: Array<{ CFBundleURLSchemes: string[] }> };
        applyAtmamisAndroidStrings: (xml: Record<string, unknown>) => { resources: { string: Array<{ $?: { name?: string }; _?: string }> } };
      };
      applyAtmamisIosPlist?: (p: Record<string, unknown>) => { CFBundleDisplayName: string; CFBundleURLTypes: Array<{ CFBundleURLSchemes: string[] }> };
      applyAtmamisAndroidStrings?: (xml: Record<string, unknown>) => { resources: { string: Array<{ $?: { name?: string }; _?: string }> } };
    };
    const plugin = pluginMod.default ?? pluginMod;
    const plist = plugin.applyAtmamisIosPlist!({
      CFBundleDisplayName: "Legacy",
      CFBundleURLTypes: [{ CFBundleURLSchemes: ["herdrpocket"] }],
    });
    assert.equal(plist.CFBundleDisplayName, "Atmamis");
    assert.deepEqual(plist.CFBundleURLTypes[0]?.CFBundleURLSchemes, ["herdrpocket", "atmamis"]);
    const plist2 = plugin.applyAtmamisIosPlist!(plist);
    assert.deepEqual(plist2.CFBundleURLTypes[0]?.CFBundleURLSchemes, ["herdrpocket", "atmamis"]);

    const stringsXml = plugin.applyAtmamisAndroidStrings!({ resources: { string: [{ $: { name: "app_name" }, _: "Legacy" }] } });
    const appName = stringsXml.resources.string.find((s) => s.$?.name === "app_name");
    assert.equal(appName?._, "Atmamis");

    const appJson = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8")) as {
      expo: {
        name: string;
        scheme: string;
        ios: { bundleIdentifier: string; infoPlist: { CFBundleDisplayName?: string; LSApplicationQueriesSchemes?: string[] } };
        android: { package: string; intentFilters: Array<{ data: Array<{ scheme: string }> }> };
        plugins: unknown[];
      };
    };
    assert.equal(appJson.expo.name, "Atmamis");
    assert.equal(appJson.expo.scheme, "herdrpocket");
    assert.equal(appJson.expo.ios.bundleIdentifier, "dev.crosery.herdrpocket");
    assert.equal(appJson.expo.android.package, "dev.crosery.herdrpocket");
    assert.equal(appJson.expo.ios.infoPlist.CFBundleDisplayName, "Atmamis");
    assert.ok(appJson.expo.ios.infoPlist.LSApplicationQueriesSchemes?.includes("itms-beta"));
    const androidSchemes = appJson.expo.android.intentFilters.flatMap((f) => f.data.map((d) => d.scheme));
    assert.ok(androidSchemes.includes("herdrpocket"));
    assert.ok(androidSchemes.includes("atmamis"));
    assert.ok(appJson.expo.plugins.includes("./plugins/withAtmamisBrand"));
  });

  test("getMobileOfficialRelayUrl supports EXPO_PUBLIC_OFFICIAL_RELAY_URL and OFFICIAL_RELAY_URL fallback with placeholder guard", () => {
    const prevExpo = process.env.EXPO_PUBLIC_OFFICIAL_RELAY_URL;
    const prevFallback = process.env.OFFICIAL_RELAY_URL;
    try {
      delete process.env.EXPO_PUBLIC_OFFICIAL_RELAY_URL;
      delete process.env.OFFICIAL_RELAY_URL;
      assert.equal(getMobileOfficialRelayUrl(), "");

      process.env.OFFICIAL_RELAY_URL = "https://hk.atmamis.app///";
      assert.equal(getMobileOfficialRelayUrl(), "https://hk.atmamis.app");
      assert.equal(isUsingMobileOfficialRelay("https://hk.atmamis.app/", null), false);
      assert.equal(isUsingMobileOfficialRelay("https://hk.atmamis.app/"), true);
      assert.equal(isUsingMobileOfficialRelay("https://self-hosted.atmamis.app"), false);

      process.env.EXPO_PUBLIC_OFFICIAL_RELAY_URL = "https://official-hk.atmamis.app/";
      assert.equal(getMobileOfficialRelayUrl(), "https://official-hk.atmamis.app");

      process.env.EXPO_PUBLIC_OFFICIAL_RELAY_URL = "https://pocket.example.com";
      assert.equal(getMobileOfficialRelayUrl(), "https://hk.atmamis.app");
    } finally {
      if (prevExpo === undefined) delete process.env.EXPO_PUBLIC_OFFICIAL_RELAY_URL;
      else process.env.EXPO_PUBLIC_OFFICIAL_RELAY_URL = prevExpo;
      if (prevFallback === undefined) delete process.env.OFFICIAL_RELAY_URL;
      else process.env.OFFICIAL_RELAY_URL = prevFallback;
    }
  });

  test("MobileOfficialServerEntry recommends Official HK server first and collapses self-hosted under Advanced in Light & Dark", () => {
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const FORBIDDEN_RETIRED_RE = /社交账号|茶话会|连接器|定时与连接|工具箱|配置/u;

    for (const dark of [false, true]) {
      host.reset();
      testEnv.dark = dark;
      const RenderEntry = MobileOfficialServerEntry as unknown as (p: Record<string, unknown>) => unknown;
      const props = {
        officialRelayUrl: "https://cloud.atmamis.app",
        officialCard: null,
        selfHostedContent: null,
      };
      const initial = host.render(RenderEntry, props);
      const txt = collectText(initial);
      assert.ok(txt.includes(OFFICIAL_RELAY_DISPLAY_NAME));
      assert.ok(txt.includes(OFFICIAL_RELAY_REGION_BADGE));
      assert.ok(txt.includes("https://cloud.atmamis.app"));
      assert.ok(txt.includes("使用自建服务器"));
      assert.equal(EMOJI_RE.test(txt), false);
      assert.equal(FORBIDDEN_RETIRED_RE.test(txt), false);
      assert.equal(findNodes(initial, (n) => n.props.testID === "mobile-self-hosted-advanced-body").length, 0);

      const toggle = findNodes(initial, (n) => n.props.testID === "mobile-self-hosted-advanced-toggle")[0]!;
      (toggle.props.onPress as () => void)();
      const expanded = host.render(RenderEntry, props);
      assert.equal(findNodes(expanded, (n) => n.props.testID === "mobile-self-hosted-advanced-body").length, 1);
    }
  });

  test("already-bound self-hosted user can 1-tap switch to Official HK server via MobileOfficialServerSwitchCard & atmamis:// callback", async () => {
    host.reset();
    testEnv.dark = false;
    testEnv.server = "https://self-hosted.atmamis.app";
    testEnv.deviceId = "dev_self_9";
    testEnv.openedUrls.length = 0;
    testEnv.savedTokens.length = 0;
    testEnv.startedLinks.length = 0;
    testEnv.stoppedLinks = 0;
    testEnv.urlListeners.clear();

    const storage = makeMemoryStorage();
    const futureExp = Date.now() + 7_200_000;
    const stateValue = "st_hk_switch_1";
    let switchedCount = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/providers")) {
        return jsonResponse(200, {
          enabled: true,
          providers: { github: { enabled: true }, google: { enabled: true } },
          boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
        });
      }
      if (url.endsWith("/v1/auth/oauth/google/start")) {
        return jsonResponse(200, {
          provider: "google",
          authorizeUrl: `https://accounts.google.com/o/oauth2/v2/auth?state=${stateValue}`,
          state: stateValue,
          expiresAt: futureExp,
        });
      }
      if (url.endsWith("/v1/auth/me")) {
        return jsonResponse(200, {
          account: { id: "acc_hk_2", tenantId: "ten_hk_2", displayName: "凌霄", createdAt: 1, updatedAt: 2 },
          tenantId: "ten_hk_2",
          provider: "google",
          identities: [],
          expiresAt: futureExp,
          authPlane: "control_plane",
          canDecryptE2eeContent: false,
        });
      }
      if (url.endsWith("/v1/auth/device")) {
        return jsonResponse(201, {
          ok: true,
          device: { id: "dev_hk_mobile_1", name: "测试手机", kind: "viewer", online: true, lastSeen: Date.now() },
          token: "hp_mobile_hk_token",
          tenantId: "ten_hk_2",
          provider: "google",
        });
      }
      return jsonResponse(404, {});
    };

    const RenderSwitch = MobileOfficialServerSwitchCard as unknown as (p: Record<string, unknown>) => unknown;
    const props = {
      officialRelayUrl: "https://cloud.atmamis.app",
      fetchImpl,
      storage,
      probeDebounceMs: 0,
      onSwitched: () => { switchedCount += 1; },
    };

    const collapsed = host.render(RenderSwitch, props);
    assert.ok(collectText(collapsed).includes("一键切用官方香港服务器"));
    assert.equal(findNodes(collapsed, (n) => n.props.testID === "mobile-official-switch-body").length, 0);

    const toggleBtn = findNodes(collapsed, (n) => n.props.testID === "mobile-settings-switch-official-btn")[0]!;
    (toggleBtn.props.onPress as () => void)();
    host.render(RenderSwitch, props);
    host.flushEffects();
    await flush();

    const expanded = host.render(RenderSwitch, props);
    const ggBtn = findNodes(expanded, (n) => n.props.testID === "official-oauth-google-btn")[0]!;
    assert.ok(ggBtn, "Google login button must appear after expanding quick-switch card");
    assert.ok(findNodes(expanded, (n) => n.props.testID === "official-oauth-github-btn").length === 1);

    await (ggBtn.props.onPress as () => Promise<void>)();
    await flush();
    assert.equal(testEnv.openedUrls.at(-1), `https://accounts.google.com/o/oauth2/v2/auth?state=${stateValue}`);

    const cbUrl = `atmamis://auth/callback#sessionToken=sess_hk_tok&provider=google&tenantId=ten_hk_2&expiresAt=${futureExp}&state=${stateValue}`;
    for (const listener of testEnv.urlListeners) listener({ url: cbUrl });
    await flush();
    await flush();

    assert.equal(testEnv.server, "https://cloud.atmamis.app");
    assert.equal(testEnv.deviceId, "dev_hk_mobile_1");
    assert.equal(testEnv.savedTokens.at(-1), "hp_mobile_hk_token");
    assert.equal(switchedCount, 1);
  });

  test("saved OAuth session while connected to self-hosted server exposes 1-tap switch button without re-login", async () => {
    host.reset();
    testEnv.dark = true;
    testEnv.server = "https://self-hosted.atmamis.app";
    testEnv.deviceId = "dev_self_old";
    testEnv.savedTokens.length = 0;
    testEnv.urlListeners.clear();

    const storage = makeMemoryStorage();
    const futureExp = Date.now() + 7_200_000;
    await storage.setItem(
      "herdr-pocket.official-oauth-session.v1",
      JSON.stringify({
        serverUrl: "https://cloud.atmamis.app",
        sessionToken: "ps_saved_session_token",
        provider: "github",
        tenantId: "ten_hk_saved",
        expiresAt: futureExp,
        account: { id: "acc_saved", tenantId: "ten_hk_saved", displayName: "清风", createdAt: 1, updatedAt: 2 },
        savedAt: Date.now(),
      }),
    );

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/providers")) {
        return jsonResponse(200, { enabled: true, providers: { github: { enabled: true }, google: { enabled: true } } });
      }
      if (url.endsWith("/v1/auth/me")) {
        return jsonResponse(200, {
          account: { id: "acc_saved", tenantId: "ten_hk_saved", displayName: "清风", createdAt: 1, updatedAt: 2 },
          tenantId: "ten_hk_saved",
          provider: "github",
          identities: [],
          expiresAt: futureExp,
          authPlane: "control_plane",
          canDecryptE2eeContent: false,
        });
      }
      if (url.endsWith("/v1/auth/device")) {
        return jsonResponse(201, {
          ok: true,
          device: { id: "dev_hk_resumed", name: "测试手机", kind: "viewer", online: true, lastSeen: Date.now() },
          token: "hp_resumed_hk_token",
          tenantId: "ten_hk_saved",
          provider: "github",
        });
      }
      return jsonResponse(404, {});
    };

    const RenderCard = MobileOfficialServerCard as unknown as (p: Record<string, unknown>) => unknown;
    const props = { serverUrl: "https://cloud.atmamis.app", embedded: true, storage, fetchImpl, probeDebounceMs: 0 };
    host.render(RenderCard, props);
    host.flushEffects();
    await flush();

    const loaded = host.render(RenderCard, props);
    const switchBtn = findNodes(loaded, (n) => n.props.testID === "official-oauth-switch-server-btn")[0]!;
    assert.ok(switchBtn, "saved official session while on self-hosted server must offer 1-tap switch button");
    assert.ok(collectText([switchBtn]).includes("一键切用官方香港服务器"));

    await (switchBtn.props.onPress as () => Promise<void>)();
    await flush();
    assert.equal(testEnv.server, "https://cloud.atmamis.app");
    assert.equal(testEnv.deviceId, "dev_hk_resumed");
    assert.equal(testEnv.savedTokens.at(-1), "hp_resumed_hk_token");
  });
});
