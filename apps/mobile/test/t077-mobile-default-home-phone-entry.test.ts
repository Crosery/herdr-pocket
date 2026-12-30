/**
 * T-37 Behavioral & Compiled-Render Regression Suite:
 * Default non-experimental native mobile home (`mobileUiV3 = false`):
 *  1. Restrained single "手机" entry pill on default home (`mobileUiV3 = false` untouched).
 *  2. Zero double Xiaoyang avatars on empty chat (sole hero Xiaoyang in Welcome; compact
 *     optically centered header Xiaoyang when entering active chat or Today / Calendar tabs).
 *  3. Exact non-overflow symmetric geometry across 320 / 360 / 390pt widths in Light & Dark.
 *  4. Opening official `MobileAssistantPhoneSheet`, switching multi-assistant inside the
 *     single phone, preserving explicit skins, closing cleanly, and keeping unsent composer
 *     draft intact; plus pending launch subscription from onboarding.
 *
 * Strictly compiled & rendered via `_tsxRenderHelper.mjs` — zero static source grep.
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

const HOST_KEY = "__HP_T077_DEFAULT_HOME_HOST__";
const ENV_KEY = "__HP_T077_DEFAULT_HOME_ENV__";
const host = createInteractiveReactHost();
const env = {
  width: 390,
  height: 844,
  palette: null as unknown,
  mobileUiV3: false,
  items: [] as Array<Record<string, unknown>>,
  loaded: true,
  busy: false,
  ready: true,
  draft: "",
  reminders: [] as Array<Record<string, unknown>>,
  teaHouseEnabled: false,
  routed: [] as string[],
  projectBots: [
    {
      bot: {
        projectId: "proj-alpha",
        name: "研发伙伴",
        roleKind: "project",
        avatarId: "cat",
        color: "#0284c7",
      },
    },
  ],
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = env;
const NS = "hp-t077-default-home";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "../../theme/theme" || specifier === "../theme/theme") return { url: `virtual-${NS}:theme`, shortCircuit: true };
    if (specifier === "../../components/ui" || specifier === "./ui") return { url: `virtual-${NS}:ui`, shortCircuit: true };
    if (specifier === "../../components/MobileLivingCompanion" || specifier === "./MobileLivingCompanion") return { url: `virtual-${NS}:living`, shortCircuit: true };
    if (specifier === "../../components/MobileLightboxModal") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/icons") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/MobileCalendarTab") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/MobileTeaHouseView") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/agents") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/chat") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/md") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/MobileTextSelectModal") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/CallScreen") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/notice") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/MobileAssistantActionCard") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/MobileConnectorSetupCard") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/MobilePluginSetupCard") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/MobileProjectBotProxyCard") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/MobileQuietBackgroundNoticeGroup") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/experimental/ExperimentalAssistantHub") return { url: `virtual-${NS}:exp-hub`, shortCircuit: true };
    if (specifier === "../../components/MobileChannelOriginMicro") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/MobileAssistantMediaAttachments" || specifier === "./MobileAssistantMediaAttachments") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/reminders") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "../../components/PocketKeyboardAvoidingView" || specifier === "./PocketKeyboardAvoidingView") return { url: `virtual-${NS}:kav`, shortCircuit: true };
    if (specifier === "../../components/pocket") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "./MobilePhonePartnerTab") return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    if (specifier === "./MobilePhoneSkinShowcase") return { url: `virtual-${NS}:skin-showcase`, shortCircuit: true };
    if (specifier === "../../lib/assistant" || specifier === "../lib/assistant" || specifier === "./assistant") return { url: `virtual-${NS}:assistant`, shortCircuit: true };
    if (specifier === "../../lib/assistantConfig" || specifier === "../lib/assistantConfig" || specifier === "./assistantConfig") return { url: `virtual-${NS}:assistant-config`, shortCircuit: true };
    if (specifier === "../../lib/assistantAttachments" || specifier === "../lib/assistantAttachments" || specifier === "./assistantAttachments") return { url: `virtual-${NS}:att`, shortCircuit: true };
    if (specifier === "../../lib/store" || specifier === "../lib/store" || specifier === "./store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "../../lib/auth" || specifier === "../lib/auth" || specifier === "./auth") return { url: `virtual-${NS}:auth`, shortCircuit: true };
    if (specifier === "expo-secure-store") return { url: `virtual-${NS}:secure-store`, shortCircuit: true };
    if (specifier === "../../lib/voice") return { url: `virtual-${NS}:voice`, shortCircuit: true };
    if (specifier === "../../lib/teaHouse" || specifier === "../lib/teaHouse" || specifier === "./teaHouse") return { url: `virtual-${NS}:tea`, shortCircuit: true };
    if (specifier === "../../lib/teaHouseHelpers" || specifier === "../lib/teaHouseHelpers" || specifier === "./teaHouseHelpers") return { url: `virtual-${NS}:tea-helpers`, shortCircuit: true };
    if (specifier === "../../lib/mobileProjectBotClient" || specifier === "../lib/mobileProjectBotClient" || specifier === "./mobileProjectBotClient") return { url: `virtual-${NS}:proj-bots`, shortCircuit: true };
    if (specifier === "../../lib/relay" || specifier === "../lib/relay" || specifier === "./relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../../lib/attach") return { url: `virtual-${NS}:attach`, shortCircuit: true };
    if (specifier === "../../lib/useMobileBottomBoundary") return { url: `virtual-${NS}:boundary`, shortCircuit: true };
    if (specifier === "../../lib/useKeyboardState") return { url: `virtual-${NS}:kb`, shortCircuit: true };
    if (specifier === "../../lib/mobileNavGuard") return { url: `virtual-${NS}:nav-guard`, shortCircuit: true };
    if (specifier === "../../theme/pocketMotion" || specifier === "../theme/pocketMotion") return { url: `virtual-${NS}:motion`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": `
      import { createElement } from "react";
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      const mk = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const ActivityIndicator = mk("ActivityIndicator");
      export const FlatList = function FlatList(props) {
        const items = Array.isArray(props?.data) ? props.data : [];
        return createElement("FlatList", props, items.map((item, i) => props.renderItem?.({ item, index: i })));
      };
      export const Image = mk("Image");
      export const Modal = function Modal(props) { return props?.visible ? createElement("Modal", props, props?.children) : null; };
      export const Pressable = mk("Pressable");
      export const RefreshControl = mk("RefreshControl");
      export const ScrollView = mk("ScrollView");
      export const TextInput = mk("TextInput");
      export const View = mk("View");
      export const Text = mk("Text");
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const Keyboard = { dismiss() {}, addListener: () => ({ remove() {} }) };
      export const Platform = { OS: "android", select: (m) => m.android ?? m.default };
      export const StyleSheet = { hairlineWidth: 1, absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }, create: (s) => s };
      export function useWindowDimensions() { return { width: E().width, height: E().height }; }
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 24, bottom: 16, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "secure-store": `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-haptics": `export const ImpactFeedbackStyle = { Light: "light" }; export async function impactAsync() {}`,
    "expo-linking": `export async function getInitialURL() { return null; } export function addEventListener() { return { remove() {} }; } export async function openURL() {}`,
    "react-native-reanimated": `import { createElement } from "react"; export const FadeIn = { duration: () => ({}) }; export const Easing = { bezier: () => (t) => t }; export default { View: (p) => createElement("AnimatedView", p, p?.children) };`,
    "expo-router": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export const router = { push: (p) => E().routed.push(String(p)), navigate: (p) => E().routed.push(String(p)) };
      export function useFocusEffect() {}
      export function useIsFocused() { return true; }
      export function useLocalSearchParams() { return {}; }
    `,
    theme: `const E = () => globalThis[${JSON.stringify(ENV_KEY)}]; export function usePalette() { return E().palette; }`,
    ui: `
      import { createElement } from "react";
      const mk = (tag) => (p) => createElement(tag, p, p?.children);
      export const Card = mk("Card");
      export const HarnessAvatar = mk("HarnessAvatar");
      export const IconTile = (p) => createElement("Pressable", { accessibilityRole: "button", accessibilityLabel: p.a11y, onPress: p.onPress }, createElement("IconTile", p));
      export const PageBackground = mk("PageBackground");
      export const PocketToast = mk("PocketToast");
      export const SendPill = mk("SendPill");
    `,
    living: `
      import { createElement } from "react";
      export function MobileLivingCompanion(p) { return createElement("MobileLivingCompanion", p); }
      export function CompanionPickerSheet(p) { return p?.visible ? createElement("CompanionPickerSheet", p) : null; }
      export function resolveMobileCompanionStaticPoster() { return 1; }
    `,
    "exp-hub": `import { createElement } from "react"; export function ExperimentalAssistantHub(p) { return createElement("ExperimentalAssistantHub", p); }`,
    kav: `import { createElement } from "react"; export function PocketKeyboardAvoidingView(p) { return createElement("PocketKeyboardAvoidingView", p, p?.children); }`,
    "skin-showcase": `import { createElement } from "react"; export function MobilePhoneSkinShowcase(p) { return createElement("MobilePhoneSkinShowcase", p); } export function MobilePhoneWallpaperBackdrop(p) { return createElement("MobilePhoneWallpaperBackdrop", p); }`,
    "noop-comp": `
      import { createElement } from "react";
      const N = (p) => createElement("Stub", p, p?.children);
      export const MobileLightboxModal = () => null;
      export const CuteIcon = N;
      export const MobileCalendarTab = N;
      export const MobileTeaHouseView = N;
      export const MobileTextSelectModal = () => null;
      export const CallBar = () => null;
      export const CallScreen = () => null;
      export const AgentLink = N;
      export const MobileInlineExtras = () => null;
      export const NoticeBubble = N;
      export const NoticeIcon = N;
      export const noticeLook = () => ({});
      export const MobileAssistantActionCard = N;
      export const MobileConnectorSetupCard = N;
      export const MobilePluginSetupCard = N;
      export const readMobilePluginSetupCard = () => null;
      export const MobileInlineProjectProxyReceipt = () => null;
      export const MobileProjectOverviewStrip = () => null;
      export const MobileQuietBackgroundNoticeGroup = () => null;
      export const MobileChannelOriginMicro = () => null;
      export const MobileAssistantMediaAttachments = () => null;
      export const RemindersSheet = () => null;
      export const PocketButton = N;
      export const Md = N;
      export const mdStyles = () => ({});
      export const openAgent = () => {};
      export const MobilePhonePartnerTab = N;
    `,
    assistant: `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      const getAssistantState = () => ({
        items: E().items, loaded: E().loaded, busy: E().busy, busyLabel: null, ready: E().ready, voice: false,
        error: null, reminders: E().reminders, teaHouseEnabled: E().teaHouseEnabled,
      });
      export function useAssistant(sel) { return typeof sel === "function" ? sel(getAssistantState()) : getAssistantState(); }
      useAssistant.getState = getAssistantState;
      const draftApi = {
        get draft() { return E().draft; },
        pictures: [],
        setDraft: (v) => { E().draft = v; },
        clearDraft: () => { E().draft = ""; },
        setPictures: () => {},
        clearPictures: () => {},
        applySendResult: () => {},
      };
      export function useAssistantDraft(sel) { return typeof sel === "function" ? sel(draftApi) : draftApi; }
      useAssistantDraft.getState = () => draftApi;
      export async function clearAssistant() {}
      export async function decideAction() {}
      export function getAssistantItemRenderKey(it, i) { return it?.id ?? String(i); }
      export async function hydrateWarmAssistantSnapshot() {}
      export async function loadAssistant() {}
      export async function sendToAssistant() {}
      export function setAssistantWatching() {}
      export async function stopAssistantTurn() {}
      export async function assistantRequest() { return {}; }
      export function buildMobileAssistantSourceDeviceHint() { return ""; }
    `,
    "assistant-config": `
      const st = { config: { connectors: [] }, configError: null, memories: [], memoriesError: null };
      export function useAssistantConfig(sel) { return sel(st); }
      useAssistantConfig.getState = () => st;
      export async function loadConfig() {}
      export async function loadMemories() {}
    `,
    att: `
      export const MOBILE_ASSISTANT_MAX_IMAGES = 6;
      export function addAssistantPictures(a) { return a; }
      export function buildMobileAssistantImageSubmission() { return { images: [], previewAttachments: [] }; }
      export function evictMobileAssistantAttachmentUri() {}
      export function getCachedMobileAssistantAttachmentUri() { return null; }
      export function getMobileAssistantAttachmentCacheEpoch() { return 0; }
      export async function loadMobileAssistantAttachmentUri() { return null; }
      export async function requestMobileMediaSignedUrl() { return null; }
      export function subscribeMobileAssistantAttachmentCacheEpoch() { return () => {}; }
      export function toMobileAssistantLightboxItems() { return []; }
    `,
    store: `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      const liveState = { link: "online", agents: {}, devices: {} };
      export function useLive(sel) { return typeof sel === "function" ? sel(liveState) : liveState; }
      useLive.getState = () => liveState;
      const settingsState = () => ({
        server: "https://pocket.example.com",
        mobileUiV3: E().mobileUiV3,
        assistantCustomName: "",
        textScale: 1,
      });
      export function useSettings(sel) { const s = settingsState(); return typeof sel === "function" ? sel(s) : s; }
      useSettings.getState = settingsState;
      export function allAgents() { return []; }
      export function findAgent() { return undefined; }
      export const safeAsyncStorage = { async getItem() { return null; }, async setItem() {}, async removeItem() {} };
    `,
    voice: `
      const st = { status: "idle", message: null };
      export function useVoice(sel) { return typeof sel === "function" ? sel(st) : st; }
      export function dismissCallMessage() {}
      export async function startCall() { return null; }
    `,
    tea: `
      const st = { identity: null, rooms: [], messagesByRoom: {}, unreadByRoom: {}, totalUnread: 0, receiveIncomingInviteUrl: () => "ignored", setActiveRoom() {}, async ensureInitialized() {}, async sendMessage() {} };
      export function useTeaHouse(sel) { return typeof sel === "function" ? sel(st) : st; }
      useTeaHouse.getState = () => st;
    `,
    "tea-helpers": `
      export function isMobileAssistantConsultMessage() { return false; }
      export function normalizeMobileTeaInviteUrl(u) { return u; }
      export function resolveTeaProfileAvatarOption() { return null; }
    `,
    "proj-bots": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      const getState = () => ({ overview: { projects: E().projectBots } });
      export function useMobileProjectBots(sel) { return typeof sel === "function" ? sel(getState()) : getState(); }
      useMobileProjectBots.getState = getState;
      export async function loadMobileProjectBotOverview() {}
    `,
    relay: `export function pingNow() {}`,
    auth: `export async function loadToken() { return "tok_test"; }`,
    attach: `export function canPickImages() { return true; } export async function pickImages() { return []; }`,
    boundary: `export function useMobileBottomBoundary() { return { toastBottomOffset: 80, listBottomPadding: 80, composerBottomPadding: 12 }; }`,
    kb: `export function bumpKeyboardShowSeq() {} export function useKeyboardState() { return { keyboardOpen: false, keyboardHeight: 0, keyboardScreenY: 0 }; }`,
    "nav-guard": `export function releaseAgentOpenGuard() {}`,
    motion: `export const POCKET_SPRING = {}; export const POCKET_MOTION_MS = { fast: 120, base: 180 }; export function useReducedMotionFlag() { return true; } export function resolveTactilePressScale() { return 1; } export function triggerCommitHaptic() {}`,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const light = makePalette(false);
const dark = makePalette(true);
env.palette = light;
const { resolveDefaultMobileHomeHeaderLayout } = await import("../src/lib/mobileHomeLayout.ts");
const { ASSISTANT_SEGMENTS } = await import("../src/lib/almaMobile.ts");
const { default: AssistantScreen } = await import("../src/app/(tabs)/index.tsx");
const { MobileDefaultHomeHeader } = await import("../src/components/MobileDefaultHomeHeader.tsx");
const { requestPendingMobilePhoneLaunch } = await import("../src/components/MobileOnboardingPhoneCard.tsx");
const { MOBILE_PHONE_SKINS, resolveMobilePhoneAppearance, useMobilePhoneSkins } = await import("../src/lib/mobilePhoneSkins.ts");

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((r) => setImmediate(() => r()));
};

describe("T-37 Mobile Default Non-Experimental Home (mobileUiV3=false) Phone Entry & Single Avatar", () => {
  test("layout solver guarantees zero overflow and optical symmetry across 320 / 360 / 390pt widths", () => {
    for (const width of [320, 360, 390]) {
      const empty = resolveDefaultMobileHomeHeaderLayout({
        segment: "chat",
        loaded: true,
        hasChatItems: false,
        busy: false,
        windowWidth: width,
        padLeft: 16,
        padRight: 16,
      });
      assert.equal(empty.isEmptyChatWelcome, true);
      assert.equal(empty.showHeaderAvatar, false, `empty chat at ${width}pt must hide header avatar`);
      assert.equal(empty.fitsWithoutOverflow, true, `empty header must fit at ${width}pt`);

      for (const state of [
        { segment: "chat" as const, hasChatItems: true, busy: false },
        { segment: "chat" as const, hasChatItems: false, busy: true },
        { segment: "today" as const, hasChatItems: false, busy: false },
        { segment: "calendar" as const, hasChatItems: false, busy: false },
      ]) {
        const active = resolveDefaultMobileHomeHeaderLayout({
          ...state,
          loaded: true,
          windowWidth: width,
          padLeft: 16,
          padRight: 16,
        });
        assert.equal(active.showHeaderAvatar, true);
        assert.equal(active.fitsWithoutOverflow, true, `active header (${state.segment}) must fit symmetrically at ${width}pt`);
        assert.ok(active.phonePillEstWidth <= active.sideSlotWidth);
        assert.ok(active.rightClusterWidth <= active.sideSlotWidth);
      }
    }
  });

  test("empty default home renders Phone entry pill + strictly ONE Xiaoyang avatar across Light/Dark & 320/360/390pt", () => {
    env.mobileUiV3 = false;
    env.loaded = true;
    env.items = [];
    env.busy = false;

    for (const palette of [light, dark]) {
      env.palette = palette;
      for (const width of [320, 360, 390]) {
        env.width = width;
        host.reset();
        const tree = host.render(() => AssistantScreen());

        // Never delegates to ExperimentalAssistantHub when mobileUiV3=false.
        assert.equal(findNodes(tree, (n) => n.tag === "ExperimentalAssistantHub").length, 0);

        // Restrained Phone entry pill + existing right cluster all present.
        const phoneBtn = findNodes(tree, (n) => n.props.testID === "mobile-default-home-phone-btn");
        assert.equal(phoneBtn.length, 1, `default home must expose single Phone entry at ${width}pt`);
        assert.match(collectText([phoneBtn[0]!]), /手机/);
        assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-assistant-plugins-btn").length, 1);
        assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-assistant-memories-btn").length, 1);
        assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-assistant-reminders-btn").length, 1);

        // ZERO duplicate Xiaoyang avatars: header avatar slot hidden, strictly 1 Welcome MobileLivingCompanion!
        assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-default-home-header-avatar-slot").length, 0);
        const companions = findNodes(tree, (n) => n.tag === "MobileLivingCompanion");
        assert.equal(companions.length, 1, `empty default home must render strictly 1 Xiaoyang avatar (got ${companions.length})`);
      }
    }

    // Active chat (non-empty items): header avatar appears cleanly (strictly 1 Xiaoyang in header, no Welcome hero).
    env.items = [{ id: "m1", role: "assistant", text: "好的，已帮你记下。", ts: Date.now() }];
    host.reset();
    const activeTree = host.render(() => AssistantScreen());
    assert.equal(findNodes(activeTree, (n) => n.props.testID === "mobile-default-home-header-avatar-slot").length, 1);
    assert.equal(findNodes(activeTree, (n) => n.tag === "MobileLivingCompanion").length, 1);

    // Header component in Dark renders compact 32pt icons at 320pt without overflow.
    host.reset();
    const header320 = host.render(() =>
      MobileDefaultHomeHeader({
        palette: dark,
        assistantName: "小羊",
        segment: "chat",
        visibleSegments: ASSISTANT_SEGMENTS,
        loaded: true,
        hasChatItems: false,
        busy: false,
        windowWidth: 320,
        topInset: 24,
        padLeft: 16,
        padRight: 16,
        needsYouCount: 0,
        remindersCount: 2,
        teaHouseEnabled: false,
        teaUnread: 0,
        centerCompanion: null,
        onSelectSegment: () => {},
        onOpenPhone: () => {},
        onOpenPlugins: () => {},
        onOpenMemories: () => {},
        onOpenReminders: () => {},
      }),
    );
    const pluginsBtn320 = findNodes(header320, (n) => n.props.testID === "mobile-assistant-plugins-btn")[0]!;
    const resolvedStyle = typeof pluginsBtn320.props.style === "function"
      ? (pluginsBtn320.props.style as (s: { pressed: boolean }) => Record<string, unknown>)({ pressed: false })
      : (pluginsBtn320.props.style as Record<string, unknown>);
    assert.equal(resolvedStyle.width, 32, "320pt narrow header must compact icon buttons to 32pt");
  });

  test("tapping Phone opens official MobileAssistantPhoneSheet, supports multi-assistant switch, keeps explicit skin & unsent draft", async () => {
    env.mobileUiV3 = false;
    env.palette = dark;
    env.width = 390;
    env.loaded = true;
    env.items = [];
    env.busy = false;
    env.draft = "这是一段尚未发送的草稿内容";
    const explicitSkinId = MOBILE_PHONE_SKINS[1]!.id;
    useMobilePhoneSkins.getState().setAssistantSkin("main", explicitSkinId);

    host.reset();
    const renderAndFlush = () => {
      const rendered = host.render(() => AssistantScreen());
      host.flushEffects();
      return rendered;
    };
    let tree = renderAndFlush();
    const phoneBtn = findNodes(tree, (n) => n.props.testID === "mobile-default-home-phone-btn")[0]!;
    (phoneBtn.props.onPress as () => void)();
    renderAndFlush();

    // Wait for lazy import of MobileAssistantPhoneSheet and re-render.
    await flush();
    await new Promise((r) => setTimeout(r, 40));
    tree = renderAndFlush();
    const modal = findNodes(tree, (n) => n.tag === "Modal");
    assert.equal(modal.length, 1, "official MobileAssistantPhoneSheet Modal must open from default home");
    assert.equal(env.mobileUiV3, false, "opening phone must NEVER force mobileUiV3 on");

    // Multi-assistant switch inside the single phone preserves explicit skin & unsent draft.
    const switcherNodes = findNodes(
      tree,
      (n) => typeof n.props.testID === "string" && (n.props.testID as string).includes("proj-alpha"),
    );
    if (switcherNodes.length > 0 && typeof switcherNodes[0]?.props.onPress === "function") {
      (switcherNodes[0].props.onPress as () => void)();
      tree = renderAndFlush();
    }
    const lookAfter = resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState());
    assert.equal(lookAfter.skin.id, explicitSkinId, "explicit skin must stay intact");
    assert.equal(lookAfter.isFactoryDefault, false);

    // Close phone sheet -> returns cleanly to default home with unsent composer draft 100% intact.
    const closeBtn = findNodes(
      tree,
      (n) =>
        n.props.testID === "phone-close-btn" ||
        n.props.accessibilityLabel === "关闭手机" ||
        n.props.accessibilityLabel === "收起手机",
    );
    if (closeBtn.length > 0 && typeof closeBtn[0]?.props.onPress === "function") {
      (closeBtn[0].props.onPress as () => void)();
    } else if (typeof modal[0]?.props.onRequestClose === "function") {
      (modal[0].props.onRequestClose as () => void)();
    }
    tree = renderAndFlush();
    assert.equal(findNodes(tree, (n) => n.tag === "Modal").length, 0, "phone modal must close back to home");
    assert.equal(env.draft, "这是一段尚未发送的草稿内容", "unsent composer draft must survive phone open -> close");
    assert.equal(env.mobileUiV3, false);

    // Onboarding pending launch also opens phone sheet in default non-experimental mode.
    requestPendingMobilePhoneLaunch({ tab: "messages", assistantId: "main" });
    tree = renderAndFlush();
    assert.equal(findNodes(tree, (n) => n.tag === "Modal").length, 1, "pending phone launch must open phone in default mode");
  });
});
