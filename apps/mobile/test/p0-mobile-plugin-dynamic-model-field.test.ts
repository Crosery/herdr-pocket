/**
 * Permanent P0 Mobile regression suite for Track 4:
 * - Verifies `MobileSdkPluginDetailPage` mounts `MobilePluginDynamicModelField` on `image-gen`,
 *   `video-gen`, and `audio-tts` with zero `expo-system-ui` dependency and zero retired copy.
 * - Verifies `mobilePluginModelsClient` Demo mode fetch + learned profile + reset lifecycle.
 */
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { getOfficialAssistantPluginMeta } from "../../../packages/protocol/src/index.ts";
import { installMobileTsxHooks, renderToStaticMarkup } from "./_tsxRenderHelper.mjs";

const storeState = { server: "demo://herdr-pocket" };
const STUBS: Record<string, string> = {
  "react-native": `
    import React from "react";
    export const Platform = { OS: "ios" };
    export const View = ({ children, testID }) => React.createElement("div", { "data-rn": "View", "data-testid": testID }, children);
    export const ScrollView = ({ children, testID }) => React.createElement("div", { "data-rn": "ScrollView", "data-testid": testID }, children);
    export const Pressable = ({ children, testID, accessibilityLabel }) =>
      React.createElement("button", { type: "button", "data-rn": "Pressable", "data-testid": testID, "aria-label": accessibilityLabel }, typeof children === "function" ? children({ pressed: false }) : children);
    export default { Platform, View, ScrollView, Pressable };
  `,
  "react-native-paper": `
    import React from "react";
    export const Text = ({ children }) => React.createElement("span", { "data-rn": "Text" }, children);
  `,
  "@expo/vector-icons": `
    import React from "react";
    export const MaterialCommunityIcons = ({ name }) => React.createElement("i", { "data-icon": name });
  `,
  "./store": `export const useSettings = { getState: () => globalThis.__hpMobileDynModelTestStore };`,
  "./auth": "export async function loadToken() { return 'tok-demo'; }",
  "./mock": `export function isMockServer(s) { return typeof s === "string" && s.startsWith("demo://"); }`,
};

(globalThis as Record<string, unknown>).__hpMobileDynModelTestStore = storeState;

installMobileTsxHooks({
  namespace: "mobile-plugin-dyn-models",
  stubs: STUBS,
  transpileTs: true,
  stripBinaryRequires: true,
});

const { MobileSdkPluginDetailPage } = await import("../src/components/MobileSdkPluginCenter.tsx");
const {
  fetchMobilePluginModels,
  getMobilePluginModels,
  resetMobilePluginLearning,
} = await import("../src/lib/mobilePluginModelsClient.ts");

const LIGHT_PALETTE = {
  ink: "#111827",
  muted: "#52525B",
  primary: "#E11D6D",
  onPrimary: "#FFFFFF",
  divider: "#E5E7EB",
  surface: "#FFFFFF",
  surface2: "#F8F9FA",
  accentText: "#BE185D",
};

test("MobileSdkPluginDetailPage renders MobilePluginDynamicModelField for image-gen, video-gen, and audio-tts with 0 retired copy", () => {
  for (const id of ["image-gen", "video-gen", "audio-tts"] as const) {
    const entry = getOfficialAssistantPluginMeta(id)!;
    assert.ok(entry);
    const html = renderToStaticMarkup(
      React.createElement(MobileSdkPluginDetailPage, {
        palette: LIGHT_PALETTE,
        entry,
        plugins: { [id]: true },
        onBack: () => {},
        onTogglePlugin: () => {},
      }),
    );
    assert.ok(html.includes(`data-testid="mobile-plugin-dynamic-model-${id}"`), `Missing dynamic model field for ${id}`);
    assert.ok(html.includes('data-testid="mobile-plugin-fetch-models-btn"'), `Missing fetch button for ${id}`);
    assert.ok(html.includes("拉取模型"));
    assert.equal(/配置|工具箱|连接器/.test(html), false, `Retired copy leaked in ${id}`);
  }
});

test("mobilePluginModelsClient Demo mode fetches modality models, profiles capabilities, and resets usage cleanly", async () => {
  const fetched = await fetchMobilePluginModels("image-gen", {
    values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1" },
  });
  assert.ok(fetched.catalog && fetched.catalog.models.length >= 3);
  assert.ok(fetched.profiles.length >= 3);
  assert.ok(fetched.usage.length >= 1);

  const cached = await getMobilePluginModels("image-gen");
  assert.equal(cached.stale, false);
  assert.equal(cached.catalog?.models.length, fetched.catalog.models.length);

  const reset = await resetMobilePluginLearning("image-gen");
  assert.deepEqual(reset.usage, []);
  assert.equal(reset.memoryTopicKey, "plugin-cap:image-gen");

  // Defensive normalization handles malformed empty payloads cleanly
  const { normalizePluginModelsApiResponse } = await import("../../../packages/protocol/src/index.ts");
  const normalized = normalizePluginModelsApiResponse("image-gen", {});
  assert.deepEqual(normalized.profiles, []);
  assert.deepEqual(normalized.usage, []);
  assert.equal(normalized.catalog, null);
});
