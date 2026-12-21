/**
 * Permanent P0 Mobile component regression suite for Track 3:
 * - Real `renderToStaticMarkup` tree assertions on `<MobileSdkPluginCenter />` and
 *   `<MobileAssistantMediaAttachments />` (ZERO `readFileSync` regex!).
 * - Verifies all 15 official assistant plugins across 4 categories, dependency chip
 *   (`联动 AI 生图`), readiness states, tool badges, 0 forbidden wording, and inline
 *   sticker/image/svg/video/audio rendering.
 * - Verifies `resolveAssistantPlugins`, `saveMobilePluginConfig`, and `testMobilePluginConfig`
 *   secret masking in demo mode.
 */
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import {
  ALL_ASSISTANT_PLUGIN_IDS,
  ASSISTANT_PLUGIN_CATEGORY_GROUPS,
  type AssistantItemAttachment,
} from "../../../packages/protocol/src/index.ts";
import { installMobileTsxHooks, renderToStaticMarkup } from "./_tsxRenderHelper.mjs";

const storeState = {
  server: "demo://herdr-pocket",
  set: () => {},
};

const STUBS: Record<string, string> = {
  "react-native": `
    import React from "react";
    export const Platform = { OS: "ios" };
    export const Linking = { openURL: async () => {} };
    export const View = ({ children, testID }) => React.createElement("div", { "data-rn": "View", "data-testid": testID }, children);
    export const Image = ({ source, testID }) => React.createElement("img", { "data-rn": "Image", "data-testid": testID, src: source?.uri || "" });
    export const Pressable = ({ children, testID, accessibilityLabel }) =>
      React.createElement("button", { type: "button", "data-rn": "Pressable", "data-testid": testID, "aria-label": accessibilityLabel }, typeof children === "function" ? children({ pressed: false }) : children);
    export const ScrollView = ({ children }) => React.createElement("div", { "data-rn": "ScrollView" }, children);
    export default { Platform, Linking, View, Image, Pressable, ScrollView };
  `,
  "react-native-paper": `
    import React from "react";
    export const Text = ({ children }) => React.createElement("span", { "data-rn": "Text" }, children);
  `,
  "@expo/vector-icons": `
    import React from "react";
    export const MaterialCommunityIcons = ({ name }) => React.createElement("i", { "data-icon": name });
  `,
  zustand: `export function create() {
    return (init) => {
      let state = {};
      const setState = (patch) => {
        const next = typeof patch === "function" ? patch(state) : patch;
        state = { ...state, ...next };
      };
      const getState = () => state;
      state = init(setState, getState);
      const hook = (sel) => (sel ? sel(state) : state);
      hook.getState = getState;
      hook.setState = setState;
      hook.subscribe = () => () => {};
      return hook;
    };
  }`,
  "./store": `export const safeAsyncStorage = { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} };
    export const useSettings = {
      getState: () => globalThis.__hpMobileSdkTestStore,
      subscribe: () => () => {},
    };`,
  "./auth": "export async function loadToken() { return 'tok-demo'; }",
  "./mock": `export function isMockServer(s) { return typeof s === "string" && s.startsWith("demo://"); }
    export const mockAssistant = {
      bind: () => {},
      state: () => ({ items: [], busy: false, ready: true, voice: false, reminders: [], settings: { confirm: "never" } }),
    };`,
  "./assistantConfig": `
    export function useAssistantConfig(sel) {
      const s = { config: { rev: 1, connectors: [] } };
      return sel ? sel(s) : s;
    }
    useAssistantConfig.getState = () => ({ config: { rev: 1, connectors: [] } });
    useAssistantConfig.setState = () => {};
    export async function loadConfig() {}
    export async function changeConfig() { return { rev: 2, connectors: [] }; }
    export function onAssistantConfigFrame() {}
    export function onAssistantMemoriesFrame() {}`,
  "./almaMobile": "export function nextAssistantDraftAfterSend(d) { return d; }",
  "./mobileCompanion": "export function resolveMobileCompanionCharacter() { return { id: 'sheep', name: '小羊' }; }",
  "./mobileLinkPriority": "export function mobileLinkPriority() { return 0; }",
  "./mobileAssistantOnboarding": `export const LEGACY_RELAY_ONBOARDING_LOCAL_TOAST = "";
    export function bindLocalOnboardingDismissalStorage() {}
    export function clearLocalAssistantOnboardingDismissed() {}
    export function isLocalAssistantOnboardingDismissed() { return false; }
    export function markLocalAssistantOnboardingDismissed() {}`,
};

(globalThis as Record<string, unknown>).__hpMobileSdkTestStore = storeState;

installMobileTsxHooks({
  namespace: "mobile-sdk-plugins",
  stubs: STUBS,
  transpileTs: true,
  stripBinaryRequires: true,
});

const mobileAssistant = await import("../src/lib/assistant.ts");
const { MobileSdkPluginCenter } = await import("../src/components/MobileSdkPluginCenter.tsx");
const { MobileAssistantMediaAttachments } = await import("../src/components/MobileAssistantMediaAttachments.tsx");

const LIGHT_PALETTE = {
  ink: "#111827",
  muted: "#52525B",
  primary: "#18181B",
  onPrimary: "#FFFFFF",
  divider: "#E5E7EB",
  surface: "#FFFFFF",
  surface2: "#F8F9FA",
  accentText: "#1D4ED8",
  accentContainer: "#EFF6FF",
};

test("MobileSdkPluginCenter renders all 15 official plugins across 4 categories with dependency chips, tool badges, and 0 retired copy", () => {
  const plugins = mobileAssistant.resolveAssistantPlugins({
    "sticker-studio": true,
    "image-gen": false,
    "diagram-craft": true,
  });

  const html = renderToStaticMarkup(
    React.createElement(MobileSdkPluginCenter, {
      palette: LIGHT_PALETTE,
      plugins,
      pluginConfigs: {
        "image-gen": {
          values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
          secrets: { apiKey: { set: true, hint: "4321" } },
        },
      },
      onTogglePlugin: () => {},
    }),
  );

  for (const group of ASSISTANT_PLUGIN_CATEGORY_GROUPS) {
    assert.ok(html.includes(`data-testid="mobile-sdk-group-${group.id}"`), `Missing group ${group.id}`);
    assert.ok(html.includes(group.labelZh), `Missing group label ${group.labelZh}`);
  }
  for (const pluginId of ALL_ASSISTANT_PLUGIN_IDS) {
    assert.ok(html.includes(`data-testid="mobile-sdk-card-${pluginId}"`), `Missing plugin card ${pluginId}`);
  }

  assert.ok(html.includes("联动 AI 生图"), "sticker-studio must show dependency chip 联动 AI 生图");
  assert.ok(html.includes("本地兜底就绪"), "sticker-studio without image-gen enabled must show 本地兜底就绪");
  assert.ok(html.includes("image_generate"), "image-gen must list tool image_generate");
  assert.ok(html.includes("sticker_create"), "sticker-studio must list tool sticker_create");
  assert.ok(html.includes("video_generate"), "video-gen must list tool video_generate");
  assert.ok(html.includes("参数设置"), "configurable SDK plugins must expose 参数设置 trigger");
  assert.equal(/配置|工具箱|连接器/.test(html), false, "Mobile SDK plugin center must never emit retired copy");
});

test("MobileAssistantMediaAttachments renders sticker, image, svg, video, and audio attachments cleanly", () => {
  const attachments: AssistantItemAttachment[] = [
    {
      id: "med_s1",
      kind: "sticker",
      name: "加油小羊",
      caption: "加油冲呀！",
      mime: "image/svg+xml",
      size: 320,
      previewUrl: "data:image/svg+xml;utf8,<svg/>",
    },
    {
      id: "med_i1",
      kind: "image",
      name: "海边插画",
      mime: "image/png",
      size: 1024,
      previewUrl: "data:image/png;base64,iVBORw0KGgo=",
    },
    {
      id: "med_v1",
      kind: "video",
      name: "日落短片.mp4",
      caption: "日落海浪",
      mime: "video/mp4",
      size: 4096,
      durationSec: 6,
      previewUrl: "https://media.example.com/demo.mp4",
    },
    {
      id: "med_a1",
      kind: "audio",
      name: "晨报语音播报",
      mime: "audio/mpeg",
      size: 2048,
      durationSec: 15,
      previewUrl: "https://media.example.com/brief.mp3",
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(MobileAssistantMediaAttachments, {
      attachments,
      palette: LIGHT_PALETTE,
      includeImages: true,
    }),
  );

  assert.ok(html.includes('data-testid="mobile-media-sticker-med_s1"'));
  assert.ok(html.includes("加油冲呀！"));
  assert.ok(html.includes('data-testid="mobile-media-image-med_i1"'));
  assert.ok(html.includes('data-testid="mobile-media-video-med_v1"'));
  assert.ok(html.includes("6s"));
  assert.ok(html.includes('data-testid="mobile-media-audio-med_a1"'));
  assert.ok(html.includes("15s"));
});

test("Mobile plugin config save/test in demo mode seals secrets (masked hint only) and updates readiness", async () => {
  const sentinel = "test-mobile-demo-secret-5566";
  const saved = await mobileAssistant.saveMobilePluginConfig("image-gen", {
    values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
    secrets: { apiKey: sentinel },
  });
  assert.equal(JSON.stringify(saved).includes(sentinel), false, "Plaintext secret must not persist in view");
  assert.equal(saved.config.secrets.apiKey?.set, true);
  assert.equal(saved.config.secrets.apiKey?.hint, "5566");
  assert.equal(saved.health.ok, true);

  const tested = await mobileAssistant.testMobilePluginConfig("image-gen");
  assert.equal(tested.ok, true);
  assert.equal(tested.state, "ready");
});
