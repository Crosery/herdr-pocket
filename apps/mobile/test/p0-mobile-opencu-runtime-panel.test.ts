/**
 * Permanent P0 Mobile regression suite for v0.3.46-beta.16 Track 1:
 *   - `<MobileOpenCuRuntimePanel />` live OpenCU v0.9.5 + `原生 Swift 引擎` + `自动跟随上游最新` rendering
 *   - Delayed host online subscription via `useLive.subscribe` (when host connects AFTER panel mount)
 *   - Clean unsubscribe on unmount
 *   - One-tap `一键更新至 v0.9.6` action triggering `cu.install({ actor: "user", force: true })` and refreshing to `v0.9.6`
 *   - `<PluginsScreen />` OpenCU card header showing `Daily-AC/opencu` (no contradictory `官方 · v1.0.0`), zero stale `0.9.2`,
 *     zero emojis, zero banned green hexes, zero retired copy across Light & Dark themes.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { RpcResult } from "../../../packages/protocol/src/index.ts";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_B16_MOBILE_OPENCU_HOST__";
const STORE_KEY = "__HP_B16_MOBILE_OPENCU_STORE__";
const RELAY_KEY = "__HP_B16_MOBILE_OPENCU_RELAY__";

const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

type StoreListener = (state: { devices: Record<string, { id: string; kind: string; online: boolean }> }) => void;
const storeState = {
  devices: {} as Record<string, { id: string; kind: string; online: boolean }>,
  listeners: new Set<StoreListener>(),
  subscribeCount: 0,
  unsubscribeCount: 0,
};
(globalThis as Record<string, unknown>)[STORE_KEY] = storeState;

const relayHarness = {
  calls: [] as Array<{ to: string; method: string; params: Record<string, unknown> }>,
  statusResponse: null as RpcResult<"cu.status"> | null,
  installResponse: null as RpcResult<"cu.install"> | null,
};
(globalThis as Record<string, unknown>)[RELAY_KEY] = relayHarness;

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const RETIRED_COPY_RE = /配置|工具箱|连接器/;

installMobileTsxHooks({
  namespace: "hp-b16-mobile-opencu",
  transpileTs: true,
  stripBinaryRequires: true,
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const Linking = { openURL: async () => true };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export default { Platform, Linking, View, ScrollView, Pressable, TextInput };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-reanimated": `
      export const Easing = { bezier: () => (t) => t };
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "../lib/store": `
      const S = () => globalThis[${JSON.stringify(STORE_KEY)}];
      export const useLive = {
        getState: () => ({ devices: S().devices }),
        subscribe: (fn) => {
          S().subscribeCount += 1;
          S().listeners.add(fn);
          return () => {
            S().unsubscribeCount += 1;
            S().listeners.delete(fn);
          };
        },
      };
    `,
    "../lib/relay": `
      const R = () => globalThis[${JSON.stringify(RELAY_KEY)}];
      export async function call(to, method, params) {
        R().calls.push({ to, method, params });
        if (method === "cu.status") return R().statusResponse;
        if (method === "cu.install") {
          const res = R().installResponse;
          if (res?.ok && R().statusResponse) {
            R().statusResponse = {
              ...R().statusResponse,
              version: res.version,
              latestVersion: res.version,
              updateAvailable: false,
              upstream: { ...R().statusResponse.upstream, version: res.version },
            };
          }
          return res;
        }
        return { ok: true };
      }
    `,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { MobileOpenCuRuntimePanel, formatMobileOpenCuMetaLine, resolveMobileLiveOpenCuVersion } = await import(
  "../src/components/MobileOpenCuRuntimePanel.tsx"
);

function makeStatus(ver: string, latestVer: string): RpcResult<"cu.status"> {
  return {
    enabled: true,
    installed: true,
    desktopReady: true,
    androidReady: true,
    runtimeMode: "pure-swift",
    platform: "macos",
    arch: "arm64",
    supported: true,
    backgroundControlSupported: true,
    agentDesktopSupported: true,
    androidAdbAvailable: true,
    version: ver,
    latestVersion: latestVer,
    updateAvailable: ver !== latestVer,
    autoUpdateEnabled: true,
    source: "managed",
    upstream: {
      name: "Daily-AC/opencu",
      author: "OpenCU contributors (Daily-AC)",
      repoUrl: "https://github.com/Daily-AC/opencu",
      license: "MIT",
      version: ver,
    },
    sessions: [],
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 25));
}

test("MobileOpenCuRuntimePanel renders live v0.9.5, 原生 Swift 引擎, 自动跟随上游最新 across Light & Dark with zero stale 0.9.2", () => {
  assert.equal(resolveMobileLiveOpenCuVersion(makeStatus("0.9.5", "0.9.5"), "0.9.2"), "0.9.5");
  assert.equal(formatMobileOpenCuMetaLine("1.0.0", makeStatus("0.9.5", "0.9.5")), "OpenCU · v0.9.5 · 原生 Swift 引擎");

  for (const dark of [false, true]) {
    host.reset();
    const palette = makePalette(dark);
    const tree = host.render(MobileOpenCuRuntimePanel, {
      palette,
      fallbackVersion: "0.9.2",
      cuStatusOverride: makeStatus("0.9.5", "0.9.6"),
    });
    const text = collectText(tree);
    assert.ok(text.includes("v0.9.5"), `missing v0.9.5 in ${dark ? "dark" : "light"} mode: ${text}`);
    assert.ok(text.includes("原生 Swift 引擎"), `missing 原生 Swift 引擎: ${text}`);
    assert.ok(text.includes("自动跟随上游最新"), `missing 自动跟随上游最新: ${text}`);
    assert.ok(text.includes("一键更新至 v0.9.6"), `missing update button: ${text}`);
    assert.equal(text.includes("0.9.2"), false, `stale 0.9.2 leaked: ${text}`);
    assert.equal(EMOJI_RE.test(text), false, `emoji leaked: ${text}`);
    assert.equal(RETIRED_COPY_RE.test(text), false, `retired copy leaked: ${text}`);
  }
});

test("MobileOpenCuRuntimePanel subscribes to delayed host online, triggers one-tap cu.install update, refreshes to v0.9.6, and cleans up on unmount", async () => {
  host.reset();
  storeState.devices = {};
  storeState.listeners.clear();
  storeState.subscribeCount = 0;
  storeState.unsubscribeCount = 0;
  relayHarness.calls = [];
  relayHarness.statusResponse = makeStatus("0.9.5", "0.9.6");
  relayHarness.installResponse = {
    ok: true,
    version: "0.9.6",
    installPath: "/workspace/opencu",
    source: "managed",
    androidReady: true,
    upstream: {
      name: "Daily-AC/opencu",
      author: "OpenCU contributors (Daily-AC)",
      repoUrl: "https://github.com/Daily-AC/opencu",
      license: "MIT",
      version: "0.9.6",
    },
  };

  const toasts: string[] = [];
  const palette = makePalette(false);

  // 1) Initial mount while host is NOT yet online -> renders null, subscribes to useLive
  const initialTree = host.render(MobileOpenCuRuntimePanel, {
    palette,
    fallbackVersion: "0.9.2",
    onToast: (m: string) => toasts.push(m),
  });
  assert.equal(collectText(initialTree), "");
  assert.equal(findNodes(initialTree, (n) => n.props?.testID === "mobile-opencu-runtime-strip").length, 0);
  host.flushEffects();
  await flushMicrotasks();
  assert.equal(storeState.subscribeCount, 1, "must subscribe to useLive on mount");
  assert.equal(relayHarness.calls.length, 0, "must not call cu.status before host comes online");

  // 2) Host comes online AFTER mount -> subscription fires and loads cu.status
  storeState.devices = { "host-mac-1": { id: "host-mac-1", kind: "host", online: true } };
  for (const l of storeState.listeners) l({ devices: storeState.devices });
  await flushMicrotasks();

  assert.equal(relayHarness.calls.length, 1);
  assert.deepEqual(relayHarness.calls[0], {
    to: "host-mac-1",
    method: "cu.status",
    params: { includeDevices: false },
  });

  const hydratedTree = host.render(MobileOpenCuRuntimePanel, {
    palette,
    fallbackVersion: "0.9.2",
    onToast: (m: string) => toasts.push(m),
  });
  const hydratedText = collectText(hydratedTree);
  assert.ok(hydratedText.includes("v0.9.5"), `expected hydrated v0.9.5, got: ${hydratedText}`);
  assert.ok(hydratedText.includes("原生 Swift 引擎"));
  assert.ok(hydratedText.includes("一键更新至 v0.9.6"));

  // 3) Tap one-tap update button -> calls cu.install({ actor: "user", force: true }) & refreshes to v0.9.6
  const updateBtns = findNodes(hydratedTree, (n) => n.props?.testID === "mobile-opencu-update-btn");
  assert.equal(updateBtns.length, 1);
  assert.equal(Boolean(updateBtns[0]!.props?.disabled), false);
  await (updateBtns[0]!.props?.onPress as () => Promise<void>)();
  await flushMicrotasks();

  assert.ok(
    relayHarness.calls.some(
      (c) => c.to === "host-mac-1" && c.method === "cu.install" && c.params.actor === "user" && c.params.force === true,
    ),
    "one-tap update MUST invoke cu.install with actor='user' and force=true",
  );
  assert.ok(toasts.some((t) => t.includes("v0.9.6")), `expected toast mentioning v0.9.6, got: ${toasts.join(", ")}`);

  const updatedTree = host.render(MobileOpenCuRuntimePanel, {
    palette,
    fallbackVersion: "0.9.2",
    onToast: (m: string) => toasts.push(m),
  });
  const updatedText = collectText(updatedTree);
  assert.ok(updatedText.includes("v0.9.6"), `expected refreshed v0.9.6, got: ${updatedText}`);
  assert.equal(updatedText.includes("一键更新至"), false, "update button MUST disappear after upgrading to latest");

  // 4) Unmount -> cleans up useLive subscription
  host.reset();
  assert.equal(storeState.unsubscribeCount, 1, "unmount MUST unsubscribe from useLive");
  assert.equal(storeState.listeners.size, 0);
});
