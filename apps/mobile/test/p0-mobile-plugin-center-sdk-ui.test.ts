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

/** Valid minimal 1x1 PNG binary payload (real PNG signature + IHDR + IDAT + IEND). */
const VALID_1X1_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0x50,
  0x0f, 0x00, 0x04, 0x85, 0x01, 0x80, 0x84, 0xa9, 0x8c, 0x21, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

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
const mobileAttachments = await import("../src/lib/assistantAttachments.ts");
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

test("P0-1 & P2-4: Mobile fetches auth-only media without previewUrl using Bearer token & exchanges signed playback ticket without leaking token", async () => {
  const expectedToken = "mobile-r2-secret-token";
  const origin = "https://pocket.example.com";
  const seenRequests: Array<{ method: string; url: string; auth?: string }> = [];
  const origFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headersMap = new Headers(init?.headers);
    const auth = headersMap.get("authorization") ?? undefined;
    seenRequests.push({ method, url: reqUrl, auth });
    if (auth !== `Bearer ${expectedToken}`) {
      return new Response(JSON.stringify({ error: { message: "unauthorized" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "GET" && reqUrl === `${origin}/v1/assistant/media/med_111111111111111111111111`) {
      return new Response(VALID_1X1_PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    if (method === "POST" && reqUrl === `${origin}/v1/assistant/media/med_222222222222222222222222/ticket`) {
      return new Response(
        JSON.stringify({
          assetId: "med_222222222222222222222222",
          url: "/v1/assistant/media/med_222222222222222222222222?t=9999999999999.0123456789abcdef.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          expiresAt: Date.now() + 120_000,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    mobileAttachments.clearMobileAssistantAttachmentCache();

    // Sticker WITHOUT previewUrl: fetched with Authorization: Bearer header
    const stickerAtt: AssistantItemAttachment = {
      id: "med_111111111111111111111111",
      kind: "sticker",
      name: "鉴权贴纸",
      caption: "无预览直拉",
      mime: "image/png",
      size: VALID_1X1_PNG_BYTES.length,
      url: "/v1/assistant/media/med_111111111111111111111111",
    };

    const unauthUri = await mobileAttachments.loadMobileAssistantAttachmentUri(stickerAtt, origin, "wrong-tok");
    assert.equal(unauthUri, null);

    const resolvedUri = await mobileAttachments.loadMobileAssistantAttachmentUri(stickerAtt, origin, expectedToken);
    assert.ok(resolvedUri && resolvedUri.startsWith("data:image/png;base64,"));

    // Verify rendered component uses cached/resolved URI without needing previewUrl
    const html = renderToStaticMarkup(
      React.createElement(MobileAssistantMediaAttachments, {
        attachments: [stickerAtt],
        palette: LIGHT_PALETTE,
        server: origin,
        getCachedUri: (att) => mobileAttachments.getCachedMobileAssistantAttachmentUri(att, origin),
      }),
    );
    assert.ok(html.includes('data-testid="mobile-media-img-med_111111111111111111111111"'));
    assert.ok(html.includes('src="data:image/png;base64,'));

    // Video attachment WITHOUT previewUrl exchanges Bearer auth for a short-lived signed ?t= URL
    const videoAtt: AssistantItemAttachment = {
      id: "med_222222222222222222222222",
      kind: "video",
      name: "生成短片.mp4",
      mime: "video/mp4",
      size: 2048,
      durationSec: 6,
      url: "/v1/assistant/media/med_222222222222222222222222",
    };
    const signedUrl = await mobileAttachments.requestMobileMediaSignedUrl(videoAtt, origin, expectedToken);
    assert.ok(signedUrl);
    assert.ok(signedUrl.startsWith(`${origin}/v1/assistant/media/med_222222222222222222222222?t=`));
    assert.equal(signedUrl.includes(expectedToken), false, "Signed playback URL must NEVER contain Bearer token");
    assert.equal(
      seenRequests.some((r) => r.method === "POST" && r.url.endsWith("/ticket") && r.auth === `Bearer ${expectedToken}`),
      true,
    );
  } finally {
    globalThis.fetch = origFetch;
    mobileAttachments.clearMobileAssistantAttachmentCache();
  }
});

test("P1-5: Mobile syncs pluginConfigs in applyAssistantState, onAssistantFrame(assistant_settings), and loadAssistantSettings()", async () => {
  // 1. applyAssistantState hydrates settings.pluginConfigs
  mobileAssistant.applyAssistantState({
    items: [],
    busy: false,
    ready: true,
    voice: false,
    reminders: [],
    settings: {
      confirm: "never",
      pluginConfigs: {
        "image-gen": {
          values: { provider: "openai_compat", baseUrl: "https://state.example.com/v1" },
          secrets: { apiKey: { set: true, hint: "1111" } },
        },
      },
    },
  });
  assert.equal(
    mobileAssistant.useAssistant.getState().pluginConfigs["image-gen"]?.values?.baseUrl,
    "https://state.example.com/v1",
  );

  // 2. Real-time WS frame `assistant_settings` updates pluginConfigs even when plugins/confirm are unchanged
  const handled = mobileAssistant.onAssistantFrame({
    type: "assistant_settings",
    settings: {
      confirm: "never",
      pluginConfigs: {
        "video-gen": {
          values: { provider: "openai_compat", baseUrl: "https://ws.example.com/v1" },
          secrets: { apiKey: { set: true, hint: "2222" } },
        },
      },
    },
  });
  assert.equal(handled, true);
  assert.equal(
    mobileAssistant.useAssistant.getState().pluginConfigs["video-gen"]?.values?.baseUrl,
    "https://ws.example.com/v1",
  );

  // 3. HTTP loadAssistantSettings() updates pluginConfigs even when every other settings field is unchanged
  const origFetch = globalThis.fetch;
  const origin = "https://pocket.example.com";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (reqUrl === `${origin}/v1/assistant/settings`) {
      return new Response(
        JSON.stringify({
          confirm: "never",
          pluginConfigs: {
            "audio-tts": {
              values: { provider: "openai_compat", baseUrl: "https://http.example.com/v1" },
              secrets: { apiKey: { set: true, hint: "3333" } },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const prevServer = storeState.server;
  storeState.server = origin;
  try {
    await mobileAssistant.loadAssistantSettings();
    assert.equal(
      mobileAssistant.useAssistant.getState().pluginConfigs["audio-tts"]?.values?.baseUrl,
      "https://http.example.com/v1",
    );
  } finally {
    globalThis.fetch = origFetch;
    storeState.server = prevServer;
  }
});
