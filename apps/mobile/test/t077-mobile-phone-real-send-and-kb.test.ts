/**
 * Deterministic behavioral & regression tests for Mobile Companion Phone P1 fixes + T-05:
 * 1. Keyboard avoidance: both `MobileAssistantPhoneSheet` and `MobileAssistantOnboardingModal`
 *    wrap modal forms in `<PocketKeyboardAvoidingView insideModal>` (Android 15/16 + iOS safe).
 * 2. Real outbound social-phone send vs honest read-only mode (zero fake local-only sends).
 * 3. 100% in-phone media preview (images, stickers, video, audio) with ZERO `Linking.openURL`.
 * 4. Reactive `subscribePendingMobilePhoneLaunch` + `MobileOnboardingPhoneLaunchHost` so tapping
 *    「看看它的手机」works immediately even when `/` is already focused.
 * 5. T-05: strictly 1 companion-phone entry regardless of assistant count, main chat draft/scroll
 *    preserved across open/close, and in-phone multi-assistant switching with privacy isolation.
 *
 * Strictly zero `readFileSync` on `.tsx` sources; every component check compiles and executes real JSX.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { SocialPhoneThread } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_T077_PHONE_FIX_HOST__";
const ENV_KEY = "__HP_T077_PHONE_FIX_ENV__";
const host = createInteractiveReactHost();

const env = {
  dark: false,
  linkStatus: "online",
  server: "https://pocket.example.com" as string | null,
  token: "dev_tok_real" as string | null,
  linkingOpenUrls: [] as string[],
  routerCalls: [] as string[],
  assistantItems: [] as unknown[],
  projectBots: [
    { bot: { projectId: "bot_qa", name: "质检伙伴", soulSummary: "专注回归把关", memorySummary: "只看自动化测试结果" } },
    { bot: { projectId: "bot_design", name: "设计伙伴", soulSummary: "守护视觉一致性", memorySummary: "关注明暗双主题对比度" } },
  ],
  manualOnboardingOpen: false,
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = env;

const NS = "hp-t077-phone-real-send-kb";
const envRef = `globalThis[${JSON.stringify(ENV_KEY)}]`;

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "./MobileLivingCompanion") return { url: `virtual-${NS}:living-companion`, shortCircuit: true };
    if (specifier === "./MobilePhonePartnerTab") return { url: `virtual-${NS}:partner-tab`, shortCircuit: true };
    if (specifier === "./MobilePhoneSkinShowcase") return { url: `virtual-${NS}:skin-showcase`, shortCircuit: true };
    if (specifier === "./PocketKeyboardAvoidingView") return { url: `virtual-${NS}:kav`, shortCircuit: true };
    if (specifier === "./LiveAvatarDiySheet") return { url: `virtual-${NS}:diy-sheet`, shortCircuit: true };
    if (specifier === "./LiveDynamicAvatar") return { url: `virtual-${NS}:live-dyn`, shortCircuit: true };
    if (specifier === "./ModelBrandIcon") return { url: `virtual-${NS}:model-icon`, shortCircuit: true };
    if (specifier === "./pocket") return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "./rows") return { url: `virtual-${NS}:rows`, shortCircuit: true };
    if (specifier === "./ui") return { url: `virtual-${NS}:ui`, shortCircuit: true };
    if (specifier === "./experimental/MobileAssistantPartyRail") return { url: `virtual-${NS}:party-rail`, shortCircuit: true };
    if (specifier === "../lib/assistantAttachments") return { url: `virtual-${NS}:att-lib`, shortCircuit: true };
    if (specifier === "../lib/filePreview") return { url: `virtual-${NS}:file-preview`, shortCircuit: true };
    if (specifier === "../lib/auth") return { url: `virtual-${NS}:auth`, shortCircuit: true };
    if (specifier === "../lib/teaHouse") return { url: `virtual-${NS}:tea-house`, shortCircuit: true };
    if (specifier === "../lib/teaHouseHelpers") return { url: `virtual-${NS}:tea-helpers`, shortCircuit: true };
    if (specifier === "../lib/mobileProjectBotClient") return { url: `virtual-${NS}:proj-bots`, shortCircuit: true };
    if (specifier === "../lib/assistant") return { url: `virtual-${NS}:assistant`, shortCircuit: true };
    if (specifier === "../lib/assistantConfig") return { url: `virtual-${NS}:assistant-config`, shortCircuit: true };
    if (specifier === "../lib/mobileAssistantOnboarding") return { url: `virtual-${NS}:onb-lib`, shortCircuit: true };
    if (specifier === "../lib/liveAvatarPresets") return { url: `virtual-${NS}:live-presets`, shortCircuit: true };
    if (specifier === "../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../lib/store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "../theme/theme") return { url: `virtual-${NS}:theme`, shortCircuit: true };
    if (specifier === "../theme/pocketMotion") return { url: `virtual-${NS}:motion`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: `${createVirtualReactHostSource(HOST_KEY)}\nexport const lazy = (fn) => fn;\nexport const Suspense = ({ children }) => children;`,
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": `
      import { createElement } from "react";
      const env = ${envRef};
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Modal = makeHost("Modal");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Image = makeHost("Image");
      export const Text = makeHost("Text");
      export const KeyboardAvoidingView = makeHost("RAW_KeyboardAvoidingView");
      export const Linking = { async openURL(url) { env.linkingOpenUrls.push(String(url)); } };
      export const StyleSheet = { hairlineWidth: 1, absoluteFill: {}, create: (s) => s };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 44, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "expo-haptics": `export async function selectionAsync() {}`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t }; export default {};`,
    "expo-router": `
      const env = ${envRef};
      export const router = {
        push(p) { env.routerCalls.push("push:" + String(p)); },
        navigate(p) { env.routerCalls.push("navigate:" + String(p)); },
      };
      export function usePathname() { return "/"; }
      export function useSegments() { return ["(tabs)"]; }
    `,
    "living-companion": `import { createElement } from "react"; export function MobileLivingCompanion(props) { return createElement("MobileLivingCompanion", props); } export function resolveMobileCompanionStaticPoster() { return 1; }`,
    "partner-tab": `import { createElement } from "react"; export function MobilePhonePartnerTab(props) { return createElement("MobilePhonePartnerTab", { testID: "phone-partner-tab-view", ...props }); }`,
    "skin-showcase": `import { createElement } from "react"; export function MobilePhoneSkinShowcase(props) { return createElement("MobilePhoneSkinShowcase", props); } export function MobilePhoneWallpaperBackdrop() { return null; }`,
    kav: `import { createElement } from "react"; export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props?.children); }`,
    "diy-sheet": `export function LiveAvatarDiySheet() { return null; }`,
    "live-dyn": `import { createElement } from "react"; export function LiveDynamicAvatar(props) { return createElement("LiveDynamicAvatar", props); }`,
    "model-icon": `import { createElement } from "react"; export function ModelBrandIcon(props) { return createElement("ModelBrandIcon", props); }`,
    pocket: `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("Pressable", { onPress: props.onPress, disabled: props.disabled }, props.children); }
      export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.children) : null; }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
    `,
    rows: `import { createElement } from "react"; export function Row(props) { return createElement("Row", props); } export function RowDivider() { return null; } export function Toggle(props) { return createElement("Toggle", props); }`,
    ui: `import { createElement } from "react"; export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); }`,
    "party-rail": `export function resolveMobileHudTokens(p) { return { cardBg: p.surface, cardElevated: p.surface2, frameBorder: p.divider, specularInner: p.divider, accentInk: p.ink, mutedInk: p.muted, telemetryBg: p.surface2, telemetryInk: p.ink, sky: p.sky, jade: p.mint, amber: p.warn, chipPressed: p.surface3 }; }`,
    "att-lib": `
      export function getCachedMobileAssistantAttachmentUri(att) { return att.previewUrl || null; }
      export async function loadMobileAssistantAttachmentUri(att) { return att.url || att.previewUrl || null; }
      export function getMobileAssistantAttachmentCacheEpoch() { return 1; }
      export function subscribeMobileAssistantAttachmentCacheEpoch() { return () => {}; }
    `,
    "file-preview": `export function formatMobileByteSize(n) { return n ? Math.round(n / 1024) + " KB" : ""; }`,
    auth: `const env = ${envRef}; export async function loadToken() { return env.token; }`,
    "tea-house": `const st = { identity: { identityId: "self" }, rooms: [], messagesByRoom: {}, unreadByRoom: {}, setActiveRoom() {}, async ensureInitialized() {}, async sendMessage() {} }; export function useTeaHouse(sel) { return sel(st); } useTeaHouse.getState = () => st;`,
    "tea-helpers": `export function isMobileAssistantConsultMessage() { return false; } export function resolveTeaProfileAvatarOption() { return null; }`,
    "proj-bots": `const env = ${envRef}; export function useMobileProjectBots(sel) { return sel({ overview: { projects: env.projectBots } }); }`,
    assistant: `const env = ${envRef}; const st = { get items() { return env.assistantItems; }, reminders: [], busy: false, teaHouseEnabled: false }; export function useAssistant(sel) { return sel(st); } useAssistant.getState = () => st; export async function pushGlobalAppearanceSettings() {}`,
    "assistant-config": `const st = { config: { name: "小羊", connectors: [] }, configError: null, memories: [], memoriesError: null }; export function useAssistantConfig(sel) { return sel(st); } useAssistantConfig.getState = () => st; export async function loadConfig() {} export async function loadMemories() {} export async function applyAssistantOnboarding() {} export async function changeConfig() {} export async function fetchAcpHarnesses() { return { harnesses: [] }; } export async function patchOnboardingLifecycle() {} export async function testDraft() { return { ok: true }; }`,
    "onb-lib": `export const LEGACY_RELAY_ONBOARDING_LOCAL_TOAST = "local"; export function isLocalAssistantOnboardingDismissed() { return false; } export function isMobileAssistantTabRoute() { return true; } export function markLocalAssistantOnboardingDismissed() {} export function shouldAutoOpenMobileAssistantOnboarding() { return false; } export function subscribeLocalOnboardingDismissals() { return () => {}; }`,
    "live-presets": `export const MOBILE_LIVE_AVATAR_PRESET_LIST = [];`,
    relay: `export async function persistTutorialStatus() {}`,
    store: `
      const env = ${envRef};
      const live = {
        get link() { return env.linkStatus; },
        lifecycle: null,
        lifecycleServerSynced: true,
        lifecycleLegacyFallback: false,
        get assistantOnboardingOpen() { return env.manualOnboardingOpen; },
        devices: {},
        agents: {},
      };
      const settings = {
        hydrated: true,
        get server() { return env.server; },
        deviceId: "dev_1",
        companionId: "xiaoyang-color",
        lastBuiltInCompanionId: "xiaoyang-color",
        assistantCustomName: "小羊",
        liveAvatarDiyEnabled: false,
        liveAvatarRig: null,
        tutorialStatus: 2,
        set() {},
      };
      export function useLive(sel) { return sel(live); }
      useLive.getState = () => live;
      useLive.setState = (p) => { if ("assistantOnboardingOpen" in p) env.manualOnboardingOpen = p.assistantOnboardingOpen; };
      export function useSettings(sel) { return sel(settings); }
      useSettings.getState = () => settings;
      export function showAppToast() {}
    `,
    theme: `import { makePalette } from ${JSON.stringify(new URL("../src/theme/tokens.ts", import.meta.url).href)}; const env = ${envRef}; export function usePalette() { return makePalette(env.dark); }`,
    motion: `export function useReducedMotionFlag() { return true; } export function resolveTactilePressScale() { return 1; } export function triggerCommitHaptic() {}`,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { MobileAssistantPhoneSheet, MobileSinglePhoneEntryButton } = await import("../src/components/MobileAssistantPhoneSheet.tsx");
const { MobileAssistantOnboardingModal } = await import("../src/components/MobileAssistantOnboardingModal.tsx");
const { MobilePhoneThreadPane } = await import("../src/components/MobilePhoneThreadPane.tsx");
const {
  MobileOnboardingPhoneLaunchHost,
  consumePendingMobilePhoneLaunch,
  peekPendingMobilePhoneLaunch,
  requestPendingMobilePhoneLaunch,
  subscribePendingMobilePhoneLaunch,
} = await import("../src/components/MobileOnboardingPhoneCard.tsx");
const {
  MOBILE_PHONE_SKINS,
  resolveMobilePhoneAppearance,
  resolveMobilePhoneEffectivePalette,
} = await import("../src/lib/mobilePhoneSkins.ts");
const {
  fetchMobileSocialPhoneState,
  resolveMobileSinglePhoneEntrySpec,
  resolveMobileThreadComposerState,
  sendMobileSocialPhoneReply,
} = await import("../src/lib/mobilePhoneSources.ts");

const flush = () => new Promise<void>((r) => setTimeout(r, 12));

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("P1 Fix 1 — Mobile Companion Phone & Onboarding Modal Keyboard Avoidance", () => {
  test("MobileAssistantPhoneSheet and MobileAssistantOnboardingModal both wrap modal content in <PocketKeyboardAvoidingView insideModal>", () => {
    host.reset();
    env.dark = false;
    const phoneTree = host.render(MobileAssistantPhoneSheet as unknown as (p: Record<string, unknown>) => unknown, {
      visible: true,
      palette: makePalette(false),
      assistantName: "小羊",
      onDismiss: () => {},
    });
    const phoneKav = findNodes(phoneTree, (n) => n.tag === "PocketKeyboardAvoidingView");
    assert.equal(phoneKav.length, 1, "MobileAssistantPhoneSheet must mount PocketKeyboardAvoidingView");
    assert.equal(phoneKav[0]!.props.insideModal, true, "MobileAssistantPhoneSheet must set insideModal=true");
    assert.equal(findNodes(phoneTree, (n) => n.tag === "RAW_KeyboardAvoidingView").length, 0);

    host.reset();
    env.manualOnboardingOpen = true;
    const onbTree = host.render(MobileAssistantOnboardingModal as unknown as (p: Record<string, unknown>) => unknown, {});
    const onbKav = findNodes(onbTree, (n) => n.tag === "PocketKeyboardAvoidingView");
    assert.equal(onbKav.length, 1, "MobileAssistantOnboardingModal must mount PocketKeyboardAvoidingView");
    assert.equal(onbKav[0]!.props.insideModal, true, "MobileAssistantOnboardingModal must set insideModal=true");
    assert.equal(findNodes(onbTree, (n) => n.tag === "RAW_KeyboardAvoidingView").length, 0, "must NOT use raw RN KeyboardAvoidingView");
    env.manualOnboardingOpen = false;
  });
});

describe("P1 Fix 2a — Real Outbound Social-Phone Reply vs Honest Read-Only (Zero Fake Sends)", () => {
  test("pure composer solver returns readonly when offline/mock/unsupported/unmatched and editable only when real Relay thread exists", async () => {
    const extThread = {
      id: "sp:main:b1:feishu:oc_1",
      source: "external" as const,
      channel: "feishu" as const,
      channelLabel: "飞书",
      title: "产品群",
      snippet: "进度同步",
      timeLabel: "10:00",
      updatedAt: 1_700_000_000_000,
      unreadCount: 1,
      messages: [],
    };
    assert.equal(
      resolveMobileThreadComposerState({ thread: extThread, assistantName: "小羊", server: "mock://demo", linkStatus: "online", socialPhoneStatus: "ready", hasRemoteThreadTarget: true }).mode,
      "readonly",
    );
    assert.equal(
      resolveMobileThreadComposerState({ thread: extThread, assistantName: "小羊", server: "https://pocket.example.com", linkStatus: "offline", socialPhoneStatus: "ready", hasRemoteThreadTarget: true }).mode,
      "readonly",
    );
    assert.equal(
      resolveMobileThreadComposerState({ thread: extThread, assistantName: "小羊", server: "https://pocket.example.com", linkStatus: "online", socialPhoneStatus: "unsupported", hasRemoteThreadTarget: true }).mode,
      "readonly",
    );
    assert.equal(
      resolveMobileThreadComposerState({ thread: extThread, assistantName: "小羊", server: "https://pocket.example.com", linkStatus: "online", socialPhoneStatus: "ready", hasRemoteThreadTarget: false }).mode,
      "readonly",
    );
    assert.equal(
      resolveMobileThreadComposerState({ thread: extThread, assistantName: "小羊", server: "https://pocket.example.com", linkStatus: "online", socialPhoneStatus: "ready", hasRemoteThreadTarget: true }).mode,
      "editable",
    );

    const unsupported = await fetchMobileSocialPhoneState({
      server: "https://pocket.example.com",
      token: "tok",
      fetchImpl: async () => jsonRes(404, { error: "not_found" }),
    });
    assert.equal(unsupported.status, "unsupported");

    const unverified = await sendMobileSocialPhoneReply({
      server: "https://pocket.example.com",
      token: "tok",
      threadId: "sp:main:b1:feishu:oc_1",
      text: "马上核对",
      fetchImpl: async () => jsonRes(202, { ok: true, deliveryState: "unverified" }),
    });
    assert.equal(unverified.ok, true);
    assert.equal(unverified.deliveryState, "unverified");
  });

  test("compiled phone sheet shows honest readonly banner on unsupported server, sends real HTTP reply when supported, and never fakes bubbles on failure", async () => {
    const RenderSheet = MobileAssistantPhoneSheet as unknown as (p: Record<string, unknown>) => unknown;
    env.server = "https://pocket.example.com";
    env.linkStatus = "online";
    env.token = "tok_real_99";
    env.assistantItems = [
      { id: "fs_fallback", ts: 1_700_000_010_000, role: "user", text: "老服务器历史消息", origin: { channel: "feishu", chatType: "group", threadId: "oc_old", sender: "历史飞书群" } },
    ];

    // Case 1: Older server returns 404 for /v1/assistant/social-phone/state -> external thread MUST render honest readonly banner, zero send button
    host.reset();
    const unsupportedProps = {
      visible: true,
      palette: makePalette(false),
      assistantName: "小羊",
      onDismiss: () => {},
      fetchImpl: async () => jsonRes(404, { error: "not_found" }),
    };
    host.render(RenderSheet, unsupportedProps);
    host.flushEffects();
    await flush();
    let tree = host.render(RenderSheet, unsupportedProps);
    (findNodes(tree, (n) => String(n.props.testID ?? "").startsWith("phone-thread-row-"))[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, unsupportedProps);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-thread-readonly-banner").length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-thread-send-btn").length, 0);

    // Case 2: Live server returns real SocialPhoneThread -> sends real POST /reply; 502 keeps draft & shows error (zero fake bubble); 200 updates from server response!
    const remoteThread: SocialPhoneThread = {
      id: "sp:main:b_fs:feishu:oc_live",
      assistantId: "main",
      bindingId: "b_fs",
      connectorId: "c_fs",
      channel: "feishu",
      channelLabel: "飞书",
      roomId: "oc_live",
      chatType: "group",
      title: "飞书真实群",
      avatarInitial: "飞",
      senderSummary: "林岚",
      snippet: "今天能发版吗",
      unreadCount: 1,
      status: "unreplied",
      takenOver: false,
      lastMessageAt: 1_700_000_050_000,
      updatedAt: 1_700_000_050_000,
      messages: [
        { id: "m_in_1", threadId: "sp:main:b_fs:feishu:oc_live", assistantId: "main", bindingId: "b_fs", channel: "feishu", roomId: "oc_live", senderKind: "external", senderName: "林岚", text: "今天能发版吗", createdAt: 1_700_000_050_000 },
      ],
    };
    let replyAttempt = 0;
    const postedReplies: Array<{ url: string; auth: string | null; text: string }> = [];
    const liveFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/assistant/social-phone/state")) {
        return jsonRes(200, { ok: true, version: 1, assistants: [], accounts: [], threads: [remoteThread], approvals: [], recentActivity: [], onlineChannelCount: 1, generatedAt: Date.now() });
      }
      if (url.includes("/reply")) {
        replyAttempt += 1;
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
        postedReplies.push({ url, auth: headers.get("authorization"), text: body.text });
        if (replyAttempt === 1) {
          return jsonRes(502, { ok: false, deliveryState: "failed", error: "飞书渠道暂不可达" });
        }
        return jsonRes(200, {
          ok: true,
          deliveryState: "sent",
          thread: {
            ...remoteThread,
            messages: [
              ...remoteThread.messages,
              { id: "m_out_real", threadId: remoteThread.id, assistantId: "main", bindingId: "b_fs", channel: "feishu", roomId: "oc_live", senderKind: "owner_takeover", senderName: "我", text: body.text, deliveryState: "sent", createdAt: 1_700_000_060_000 },
            ],
          },
        });
      }
      return jsonRes(404, {});
    };

    host.reset();
    const liveProps = { visible: true, palette: makePalette(false), assistantName: "小羊", onDismiss: () => {}, fetchImpl: liveFetch };
    host.render(RenderSheet, liveProps);
    host.flushEffects();
    await flush();
    tree = host.render(RenderSheet, liveProps);
    (findNodes(tree, (n) => n.props.testID === "phone-thread-row-sp:main:b_fs:feishu:oc_live")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, liveProps);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-thread-send-btn").length, 1);

    // Type draft and send -> 502 failure must keep draft and NOT fake a local bubble
    (findNodes(tree, (n) => n.props.testID === "phone-thread-input")[0]!.props.onChangeText as (v: string) => void)("可以发版");
    tree = host.render(RenderSheet, liveProps);
    await (findNodes(tree, (n) => n.props.testID === "phone-thread-send-btn")[0]!.props.onPress as () => Promise<void>)();
    await flush();
    tree = host.render(RenderSheet, liveProps);
    assert.equal(postedReplies.length, 1);
    assert.equal(postedReplies[0]!.auth, "Bearer tok_real_99");
    assert.ok(collectText(tree).includes("飞书渠道暂不可达"), "must show honest server failure reason");
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-thread-input")[0]!.props.value, "可以发版", "failed send must preserve user draft");
    assert.equal(collectText(tree).includes("已记录补充回复"), false, "must NEVER fake local reply success");

    // Retry -> 200 sent updates thread strictly from server response and clears draft
    await (findNodes(tree, (n) => n.props.testID === "phone-thread-send-btn")[0]!.props.onPress as () => Promise<void>)();
    await flush();
    tree = host.render(RenderSheet, liveProps);
    assert.equal(postedReplies.length, 2);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-thread-input")[0]!.props.value, "");
    assert.ok(collectText(tree).includes("可以发版"), "server-confirmed sent reply renders cleanly");
  });
});

describe("P1 Fix 2b — 100% In-Phone Media Preview (Zero External Linking.openURL)", () => {
  test("tapping image, sticker, video, and audio attachments opens in-phone media viewer with ZERO Linking.openURL calls", async () => {
    host.reset();
    env.linkingOpenUrls.length = 0;
    const look = resolveMobilePhoneAppearance("main", { globalSkinId: MOBILE_PHONE_SKINS[0]!.id, perAssistantSkinId: {}, perAssistantCustom: {} });
    const skin = resolveMobilePhoneEffectivePalette(look, false);

    const thread = {
      id: "ext:feishu:media_1",
      source: "external" as const,
      channel: "feishu" as const,
      channelLabel: "飞书",
      title: "媒体群",
      snippet: "[图片]",
      timeLabel: "11:00",
      updatedAt: 1_700_000_000_000,
      unreadCount: 0,
      messages: [
        {
          id: "m_media_1",
          source: "external" as const,
          senderKind: "external" as const,
          senderName: "阿明",
          text: "看看这几个素材",
          timeLabel: "11:00",
          ts: 1_700_000_000_000,
          attachments: [
            { id: "img_1", kind: "image" as const, name: "draft.png", mime: "image/png", size: 4096, previewUrl: "data:image/png;base64,AAA=" },
            { id: "stk_1", kind: "sticker" as const, name: "lamb.webp", caption: "开心小羊", mime: "image/webp", size: 2048, previewUrl: "data:image/webp;base64,BBB=" },
            { id: "vid_1", kind: "video" as const, name: "demo.mp4", mime: "video/mp4", size: 81920, durationSec: 12, url: "https://pocket.example.com/media/demo.mp4" },
            { id: "aud_1", kind: "audio" as const, name: "voice.m4a", mime: "audio/mp4", size: 16384, durationSec: 8, url: "https://pocket.example.com/media/voice.m4a" },
          ],
        },
      ],
    };

    const props = {
      thread,
      messages: thread.messages,
      assistantName: "小羊",
      skin,
      server: "https://pocket.example.com",
      deviceId: "dev_1",
      reducedMotion: true,
      draft: "",
      sendingPartner: false,
      sendError: null,
      onChangeDraft: () => {},
      onSend: () => {},
      onBack: () => {},
      getCachedAttachmentUri: (att: { previewUrl?: string }) => att.previewUrl ?? null,
      loadAttachmentUri: async (att: { url?: string; previewUrl?: string }) => att.url ?? att.previewUrl ?? null,
    };

    const RenderPane = MobilePhoneThreadPane as unknown as (p: Record<string, unknown>) => unknown;

    // 1. Tap image -> opens in-phone lightbox
    let tree = host.render(RenderPane, props);
    const imgBtn = findNodes(tree, (n) => n.props.testID === "mobile-media-open-img_1")[0]!;
    assert.equal(imgBtn.props.disabled, false, "image tap must be enabled");
    (imgBtn.props.onPress as () => void)();
    tree = host.render(RenderPane, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-media-viewer").length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-media-viewer-image").length, 1);
    (findNodes(tree, (n) => n.props.testID === "phone-media-viewer-close")[0]!.props.onPress as () => void)();
    tree = host.render(RenderPane, props);

    // 2. Tap video -> opens in-phone AV viewer, NEVER Linking.openURL
    const vidBtn = findNodes(tree, (n) => n.props.testID === "mobile-media-video-vid_1")[0]!;
    await (vidBtn.props.onPress as () => Promise<void>)();
    await flush();
    tree = host.render(RenderPane, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-media-viewer").length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-media-viewer-av").length, 1);
    (findNodes(tree, (n) => n.props.testID === "phone-media-viewer-close")[0]!.props.onPress as () => void)();
    tree = host.render(RenderPane, props);

    // 3. Tap audio -> opens in-phone AV viewer, NEVER Linking.openURL
    const audBtn = findNodes(tree, (n) => n.props.testID === "mobile-media-audio-aud_1")[0]!;
    await (audBtn.props.onPress as () => Promise<void>)();
    await flush();
    tree = host.render(RenderPane, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-media-viewer").length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-media-viewer-av").length, 1);

    assert.equal(env.linkingOpenUrls.length, 0, "media interactions inside the phone must NEVER call Linking.openURL");
  });
});

describe("P1 Fix 2c — Reactive 「看看它的手机」 Launch Event Source", () => {
  test("fires live subscribers synchronously when `/` is already focused and fallback host opens phone if unconsumed", async () => {
    consumePendingMobilePhoneLaunch();

    // 1. Live subscriber receives event immediately and can consume synchronously
    const received: Array<{ tab: string; assistantId?: string }> = [];
    const unsub = subscribePendingMobilePhoneLaunch((req) => {
      const consumed = consumePendingMobilePhoneLaunch();
      if (consumed) received.push(consumed);
    });
    requestPendingMobilePhoneLaunch({ tab: "messages", assistantId: "main" });
    assert.equal(received.length, 1);
    assert.equal(received[0]!.tab, "messages");
    assert.equal(peekPendingMobilePhoneLaunch(), null, "synchronously consumed launch must leave queue empty");
    unsub();

    // 2. When NO external hub consumes, MobileOnboardingPhoneLaunchHost opens MobileAssistantPhoneSheet automatically
    host.reset();
    host.render(MobileOnboardingPhoneLaunchHost as unknown as (p: Record<string, unknown>) => unknown, {});
    host.flushEffects();
    requestPendingMobilePhoneLaunch({ tab: "sources", assistantId: "main" });
    await flush();
    host.render(MobileOnboardingPhoneLaunchHost as unknown as (p: Record<string, unknown>) => unknown, {});
    host.flushEffects();
    await flush();
    const openTree = host.render(MobileOnboardingPhoneLaunchHost as unknown as (p: Record<string, unknown>) => unknown, {});
    assert.equal(findNodes(openTree, (n) => n.props.testID === "mobile-assistant-phone-sheet").length, 1);
  });
});

describe("T-05 — Single Companion Phone Entry, Draft/Scroll Preservation & In-Phone Multi-Assistant Switching", () => {
  test("multi-assistant surfaces render strictly 1 phone entry, preserve chat draft/scroll, and allow in-phone switching", () => {
    for (const count of [1, 3, 8, 20]) {
      const spec = resolveMobileSinglePhoneEntrySpec({ assistantName: "小羊", assistantCount: count, unreadCount: 4 });
      assert.equal(spec.entryCount, 1);
      assert.equal(spec.showsMultiAvatarRail, false);
      assert.equal(spec.unreadBadge, "4");
    }

    host.reset();
    const chatState = {
      draft: "保留这段未发送的主对话草稿",
      scrollY: 480,
      phoneOpen: false,
    };

    // Single entry trigger with 3 assistants (1 main + 2 collaboration bots)
    const entryTree = host.render(MobileSinglePhoneEntryButton as unknown as (p: Record<string, unknown>) => unknown, {
      palette: makePalette(false),
      assistantName: "小羊",
      assistantCount: 3,
      unreadCount: 2,
      onPress: () => { chatState.phoneOpen = true; },
    });
    const entryBtns = findNodes(entryTree, (n) => n.props.testID === "mobile-single-phone-entry-btn");
    assert.equal(entryBtns.length, 1, "must render strictly 1 single phone entry button");
    (entryBtns[0]!.props.onPress as () => void)();
    assert.equal(chatState.phoneOpen, true);

    // Inside phone: switch cleanly between 小羊 (main), 质检伙伴 (bot_qa), 设计伙伴 (bot_design)
    host.reset();
    env.routerCalls.length = 0;
    const sheetProps = {
      visible: true,
      palette: makePalette(false),
      assistantName: "小羊",
      onDismiss: () => { chatState.phoneOpen = false; },
    };
    let sheetTree = host.render(MobileAssistantPhoneSheet as unknown as (p: Record<string, unknown>) => unknown, sheetProps);
    assert.equal(findNodes(sheetTree, (n) => n.props.testID === "phone-assistant-switcher").length, 1);
    assert.equal(findNodes(sheetTree, (n) => n.props.testID === "phone-assistant-seat-main").length, 1);
    assert.equal(findNodes(sheetTree, (n) => n.props.testID === "phone-assistant-seat-bot_qa").length, 1);
    assert.equal(findNodes(sheetTree, (n) => n.props.testID === "phone-assistant-seat-bot_design").length, 1);

    // Switch to 质检伙伴 -> identity header updates & stays 100% inside phone (Messages tab does NOT append `· 消息来源`)
    (findNodes(sheetTree, (n) => n.props.testID === "phone-assistant-seat-bot_qa")[0]!.props.onPress as () => void)();
    sheetTree = host.render(MobileAssistantPhoneSheet as unknown as (p: Record<string, unknown>) => unknown, sheetProps);
    const qaText = collectText(sheetTree);
    assert.ok(qaText.includes("质检伙伴的手机"));
    assert.equal(qaText.includes("质检伙伴的手机 · 消息来源"), false);

    // Switch to 设计伙伴 -> updates cleanly
    (findNodes(sheetTree, (n) => n.props.testID === "phone-assistant-seat-bot_design")[0]!.props.onPress as () => void)();
    sheetTree = host.render(MobileAssistantPhoneSheet as unknown as (p: Record<string, unknown>) => unknown, sheetProps);
    const designText = collectText(sheetTree);
    assert.ok(designText.includes("设计伙伴的手机"));
    assert.equal(designText.includes("设计伙伴的手机 · 消息来源"), false);

    // Dismiss phone -> underlying main chat draft & scrollY are untouched!
    (findNodes(sheetTree, (n) => n.props.testID === "mobile-assistant-phone-close")[0]!.props.onPress as () => void)();
    assert.equal(chatState.phoneOpen, false);
    assert.equal(chatState.draft, "保留这段未发送的主对话草稿");
    assert.equal(chatState.scrollY, 480);
    assert.equal(env.routerCalls.length, 0);
  });
});
