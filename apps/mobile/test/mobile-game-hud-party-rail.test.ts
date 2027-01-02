/**
 * Deterministic unit, property-based & real-compiled-component verification suite for
 * Native-Harmonized Outer Mobile Assistant Hub Chrome, WCAG AA Contrast (>= 4.5:1 text / >= 3.0:1 UI),
 * Two-Zone Party Rail (1 / 2-5 / 6+ overflow + searchable roster), Clean Hero & Inline Notice Badges,
 * Onboarding Companion Phone Discovery Card, Quick-Access Phone Tabs, and Tactile Motion.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { seeded } from "../../../tests/_seed.ts";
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
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_GAME_HUD_HOST__";
const PHONE_LAUNCH_LOG_KEY = "__HP_MOBILE_GAME_HUD_PHONE_LOG__";
const host = createInteractiveReactHost();
const phoneLaunchLog: Array<{ initialTab?: string; initialAssistantId?: string; visible?: boolean }> = [];
const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[PHONE_LAUNCH_LOG_KEY] = phoneLaunchLog;

const NS = "hp-mobile-game-hud";
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const RETIRED_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
const TOKENS_URL = new URL("../src/theme/tokens.ts", import.meta.url).href;

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier === "../MobileAssistantPhoneSheet") return { url: `virtual-${NS}:phone-sheet`, shortCircuit: true };
    if (specifier === "../pocket" || specifier.endsWith("/components/pocket")) return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "../../lib/useKeyboardState") return { url: `virtual-${NS}:useKeyboardState`, shortCircuit: true };
    if (specifier === "./ExperimentalActiveRoomView") return { url: `virtual-${NS}:active-room`, shortCircuit: true };
    if (specifier === "./PhoneIdentityFields") return { url: `virtual-${NS}:phone-identity-fields`, shortCircuit: true };
    if (specifier === "../PocketKeyboardAvoidingView") return { url: `virtual-${NS}:kav`, shortCircuit: true };
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return { url: `virtual-${NS}:theme`, shortCircuit: true };
    if (specifier === "./chat") return { url: `virtual-${NS}:chat`, shortCircuit: true };
    if (specifier === "./md") return { url: `virtual-${NS}:md`, shortCircuit: true };
    if (specifier === "./icons") return { url: `virtual-${NS}:icons`, shortCircuit: true };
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
      export const Modal = makeHost("Modal");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const PanResponder = { create: (panHandlers) => ({ panHandlers }) };
      export const StyleSheet = { hairlineWidth: 1, absoluteFill: {}, create: (s) => s, flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s || {}) };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
      export function IconButton(props) { return createElement("IconButton", props); }
    `,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "expo-router": `export const router = { push() {}, replace() {}, back() {}, navigate() {} }; export function useIsFocused() { return true; } export function useFocusEffect() {}`,
    "react-native-reanimated": `
      import { createElement, useRef } from "react";
      export default { View: function AnimatedView(props) { return createElement("AnimatedView", props, props?.children); } };
      export const Easing = { bezier: () => (t) => t };
      export const useReducedMotion = () => false;
      export const cancelAnimation = () => {};
      export const useAnimatedStyle = (fn) => fn();
      export const useSharedValue = (v) => { const ref = useRef(v); return { get: () => ref.current, set: (next) => { ref.current = next; } }; };
      export const withTiming = (x) => x;
      export const withRepeat = (x) => x;
      export const withSpring = (x, _opts, cb) => { cb?.(true); return x; };
    `,
    "react-native-worklets": `export const scheduleOnRN = (fn) => fn();`,
    "expo-haptics": `export const ImpactFeedbackStyle = { Light: "light" }; export async function impactAsync() {}`,
    "expo-secure-store": `export async function getItemAsync() { return "tok"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "@react-native-async-storage/async-storage": `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`,
    "expo-constants": `export default { expoConfig: { version: "0.3.47" }, nativeAppVersion: "0.3.47" };`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    theme: `
      import { makePalette } from "${TOKENS_URL}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    pocket: `
      import { createElement } from "react";
      export function PocketSheet(props) {
        if (!props.visible) return null;
        return createElement("PocketSheet", props, props.title ? createElement("Text", null, props.title) : null, props.children);
      }
    `,
    "phone-sheet": `
      import { createElement } from "react";
      export function MobileAssistantPhoneSheet(props) {
        globalThis.${PHONE_LAUNCH_LOG_KEY}.push({ visible: props.visible, initialTab: props.initialTab, initialAssistantId: props.initialAssistantId });
        return props.visible ? createElement("MobileAssistantPhoneSheet", props) : null;
      }
    `,
    "phone-identity-fields": `
      export function PhoneIdentityFields() { return null; }
      export function ProfileSummary() { return null; }
      export function usePhoneProfile() { return { journal: { dismiss() {} } }; }
    `,
    kav: `import { createElement } from "react"; export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props?.children); }`,
    "active-room": `export function ExperimentalActiveRoomView() { return null; }`,
    useKeyboardState: `export function useKeyboardState() { return { keyboardOpen: false, keyboardHeight: 0, keyboardScreenY: 844, showSeq: 0 }; }`,
    chat: `export function mdStyles() { return { body: {} }; }`,
    md: `import { createElement } from "react"; export function Md(props) { return createElement("Md", props, props?.children); }`,
    icons: `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { computeWcagContrastRatio, useMobilePhoneSkins } = await import("../src/lib/mobilePhoneSkins.ts");
const motionMod = await import("../src/theme/pocketMotion.ts");
const chromeMod = await import("../src/components/experimental/MobileHudChrome.tsx");
const partyRailMod = await import("../src/components/experimental/MobileAssistantPartyRail.tsx");
const heroMod = await import("../src/components/experimental/PhoneAssistantHero.tsx");
const hubMod = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const noticeMod = await import("../src/components/notice.tsx");
const onboardingPhoneMod = await import("../src/components/MobileOnboardingPhoneCard.tsx");
const { HERO_LAYOUT_HEIGHT_DP } = await import("../src/lib/mobileScrollStability.ts");
const { useLive } = await import("../src/lib/store.ts");
const { useAssistant } = await import("../src/lib/assistant.ts");
const { useMobileProjectBots } = await import("../src/lib/mobileProjectBotClient.ts");
const { useMobileBotCollaboration } = await import("../src/lib/mobileBotCollaborationClient.ts");
const brandWatchdogUrl = new URL("../../../scripts/verify/brand-hygiene-watchdog.mjs", import.meta.url).href;
const { scanBrandText } = (await import(brandWatchdogUrl)) as {
  scanBrandText: (file: string, source: string) => Array<{ file: string; line: number; ruleId: string; match: string }>;
};

function makeMember(
  id: string,
  name: string,
  overrides: Partial<import("../src/components/experimental/MobileAssistantPartyRail.tsx").MobilePartyMember> = {},
): import("../src/components/experimental/MobileAssistantPartyRail.tsx").MobilePartyMember {
  return {
    id,
    name,
    role: "专职助理",
    project: `proj-${id}`,
    unreadCount: 0,
    status: "live",
    lastActiveAt: 1000,
    ...overrides,
  };
}

function assertCleanCopy(label: string, text: string): void {
  assert.equal(EMOJI_RE.test(text), false, `${label}: zero emojis allowed`);
  assert.equal(RETIRED_RE.test(text), false, `${label}: zero retired wording allowed`);
  assert.equal(text.includes("/v1/assistant/"), false, `${label}: zero raw internal API paths`);
  assert.equal(scanBrandText(label, text).length, 0, `${label}: zero brand hygiene violations`);
}

describe("Native-Harmonized Mobile Outer Hub Chrome, Party Rail, Hero, Inline Notices & Motion", () => {
  test("1. buildMobilePartyRailSlots & filterMobilePartyRoster enforce 1 / 2-5 / 6+ caps, deterministic ordering, and 500-trial PBT", () => {
    const single = partyRailMod.buildMobilePartyRailSlots([makeMember("main", "小羊", { isMain: true, pinned: true })], "main");
    assert.equal(single.mode, "single");
    assert.equal(single.visible.length, 1);
    assert.equal(single.overflowCount, 0);

    const five = partyRailMod.buildMobilePartyRailSlots(
      [
        makeMember("b3", "测试", { lastActiveAt: 300 }),
        makeMember("main", "小羊", { isMain: true, pinned: true, lastActiveAt: 100 }),
        makeMember("b1", "架构", { lastActiveAt: 500 }),
        makeMember("b2", "发版", { pinned: true, lastActiveAt: 200 }),
        makeMember("b4", "运维", { lastActiveAt: 500 }),
      ],
      "b3",
    );
    assert.equal(five.mode, "rail");
    assert.equal(five.visible.length, 5);
    assert.equal(five.overflowCount, 0);
    assert.deepEqual(five.ordered.map((m) => m.id), ["b3", "b2", "main", "b1", "b4"]);

    const eightMembers = [
      makeMember("main", "小羊", { isMain: true, pinned: true, lastActiveAt: 9000, unreadCount: 1 }),
      makeMember("p1", "前端管家", { project: "web-ui", role: "界面打磨", lastActiveAt: 8000, unreadCount: 2 }),
      makeMember("p2", "接口助手", { project: "relay-core", role: "协议守护", lastActiveAt: 7000 }),
      makeMember("p3", "质量哨兵", { project: "qa-suite", role: "回归验证", lastActiveAt: 6000 }),
      makeMember("p4", "编译顾问", { project: "build-ci", role: "发布打包", lastActiveAt: 5000, unreadCount: 3 }),
      makeMember("p5", "文档整理", { project: "docs-hub", role: "版本说明", lastActiveAt: 4000, unreadCount: 1 }),
      makeMember("p6", "监控巡检", { project: "ops-watch", role: "节点探活", lastActiveAt: 3000 }),
      makeMember("p7", "安全复核", { project: "sec-audit", role: "权限巡查", lastActiveAt: 2000, unreadCount: 4 }),
    ];
    const eight = partyRailMod.buildMobilePartyRailSlots(eightMembers, "main");
    assert.equal(eight.mode, "overflow");
    assert.equal(eight.visible.length, 4);
    assert.equal(eight.overflowCount, 4);
    assert.equal(eight.overflowUnreadCount, 8);

    assert.deepEqual(partyRailMod.filterMobilePartyRoster(eightMembers, "build-ci", "main").map((m) => m.id), ["p4"]);
    assert.deepEqual(partyRailMod.filterMobilePartyRoster(eightMembers, "回归验证", "main").map((m) => m.id), ["p3"]);
    assert.deepEqual(partyRailMod.filterMobilePartyRoster(eightMembers, "安全", "main").map((m) => m.id), ["p7"]);
    assert.equal(partyRailMod.filterMobilePartyRoster(eightMembers, "   ", "main").length, 8);

    const rng = seeded(0x2605_a1);
    for (let trial = 0; trial < 500; trial += 1) {
      const n = 1 + rng(12);
      const base = Array.from({ length: n }, (_, i) =>
        makeMember(`bot-${String(i).padStart(2, "0")}`, `助理${i}`, {
          pinned: rng(4) === 0,
          unreadCount: rng(5),
          lastActiveAt: rng(10) * 100,
        }),
      );
      const shuffled = [...base];
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = rng(i + 1);
        const tmp = shuffled[i]!;
        shuffled[i] = shuffled[j]!;
        shuffled[j] = tmp;
      }
      const activeId = base[rng(n)]!.id;
      const planA = partyRailMod.buildMobilePartyRailSlots(base, activeId);
      const planB = partyRailMod.buildMobilePartyRailSlots(shuffled, activeId);
      assert.deepEqual(planA.ordered.map((m) => m.id), planB.ordered.map((m) => m.id));
      assert.equal(planA.ordered[0]!.id, activeId);
      if (n >= 6) {
        assert.equal(planA.mode, "overflow");
        assert.equal(planA.visible.length, 4);
        assert.equal(planA.overflowCount, n - 4);
      }
    }

    assert.equal(partyRailMod.formatHudIndex(0), "01");
    assert.equal(partyRailMod.formatHudIndex(9), "10");
    assert.equal(partyRailMod.resolveMobileHudBeacon({ online: false }).code, "OFFLINE");
    assert.equal(partyRailMod.resolveMobileHudBeacon({ online: true, urgent: true }).code, "ALERT");
    assert.equal(partyRailMod.resolveMobileHudBeacon({ online: true, waiting: true }).code, "WAIT");
    assert.equal(partyRailMod.resolveMobileHudBeacon({ online: true, busy: true }).code, "SYNC");
    assert.equal(partyRailMod.resolveMobileHudBeacon({ online: true }).code, "LIVE");
  });

  test("2. Real compiled <MobileAssistantPartyRail /> renders clean hairline 1 / 3 / 8 assistant modes, searchable roster sheet & 4-App quick strip across Light & Dark", () => {
    const RenderRail = partyRailMod.MobileAssistantPartyRail as unknown as (props: Record<string, unknown>) => unknown;

    for (const dark of [false, true]) {
      const p = makePalette(dark);
      const hud = partyRailMod.resolveMobileHudTokens(p);
      assert.equal(hud.dark, dark);
      assert.notEqual(hud.cardBg, "#FF7EA8");
      assert.notEqual(hud.cardBg, "#E2E9E4");
      assert.notEqual(hud.cardBg, "#172D31");

      // Mode A: 1 assistant -> single companion row + 4-App Phone Command Strip (`消息 / 伙伴 / 来源 / 装扮`)
      host.reset();
      host.setDark(dark);
      const opened: Array<{ assistantId: string; tab?: string }> = [];
      const tree1 = host.render(RenderRail, {
        palette: p,
        assistantName: "小羊",
        online: true,
        busy: false,
        urgentCount: 0,
        activeAssistantId: "main",
        renderMainAvatar: () => null,
        onOpenPhone: (o: { assistantId: string; tab?: string }) => opened.push(o),
        membersOverride: [makeMember("main", "小羊", { isMain: true, pinned: true, active: true })],
      });
      const deckNode = findNodes(tree1, (n) => n.props.testID === "mobile-party-hud-bar")[0]!;
      assert.equal(flattenStyle(deckNode.props.style).borderWidth, 1, `dark=${dark}: outer deck must use refined 1px hairline border`);
      assert.equal(findNodes(tree1, (n) => n.props.testID === "mobile-party-zone-squad").length, 1);
      assert.equal(findNodes(tree1, (n) => n.props.testID === "mobile-party-single-badge").length, 1);
      assert.equal(findNodes(tree1, (n) => n.props.testID === "mobile-party-overflow-chip").length, 0);
      assert.equal(findNodes(tree1, (n) => n.props.testID === "mobile-party-roster-sheet").length, 0);
      const text1 = collectText(tree1);
      assert.ok(text1.includes("小羊 · 随身手机"), `dark=${dark}: single mode must show clean companion phone title`);
      assert.ok(text1.includes("消息") && text1.includes("伙伴") && text1.includes("来源") && text1.includes("装扮"));
      assertCleanCopy(`PartyRail-1 dark=${dark}`, text1);

      for (const tab of ["messages", "partners", "sources", "dressup"] as const) {
        const btn = findNodes(tree1, (n) => n.props.testID === `mobile-hud-quick-${tab}`)[0];
        assert.ok(btn, `missing quick action button for ${tab}`);
        const st = flattenStyle(btn.props.style);
        assert.equal(st.borderWidth, 1, `dark=${dark}: ${tab} launcher must use clean 1px hairline border`);
        assert.equal(st.borderBottomWidth, undefined, `dark=${dark}: ${tab} launcher must NOT have heavy 3px comic slab border`);
        (btn.props.onPress as () => void)();
      }
      assert.deepEqual(opened.map((x) => x.tab), ["messages", "partners", "sources", "dressup"]);

      // Mode B: 3 assistants -> horizontal rail, 3 hairline slots, 0 overflow
      host.reset();
      host.setDark(dark);
      opened.length = 0;
      const members3 = [
        makeMember("main", "小羊", { isMain: true, pinned: true }),
        makeMember("bot-fe", "前端", { unreadCount: 2, status: "waiting", lastActiveAt: 500 }),
        makeMember("bot-qa", "质检", { status: "sync", lastActiveAt: 400 }),
      ];
      const tree3 = host.render(RenderRail, {
        palette: p,
        assistantName: "小羊",
        online: true,
        busy: false,
        urgentCount: 0,
        activeAssistantId: "main",
        renderMainAvatar: () => null,
        onOpenPhone: (o: { assistantId: string; tab?: string }) => opened.push(o),
        membersOverride: members3,
      });
      assert.equal(findNodes(tree3, (n) => n.props.testID === "mobile-party-rail").length, 1);
      const slots3 = findNodes(tree3, (n) => String(n.props.testID ?? "").startsWith("mobile-party-slot-"));
      assert.equal(slots3.length, 3);
      for (const slot of slots3) {
        assert.equal(flattenStyle(slot.props.style).borderWidth, 1, `dark=${dark}: party slot must use 1px hairline border`);
        assert.equal(flattenStyle(slot.props.style).borderBottomWidth, undefined, `dark=${dark}: party slot must not have heavy bottom bevel`);
      }
      assert.equal(findNodes(tree3, (n) => n.props.testID === "mobile-party-unread-bot-fe").length, 1);
      assert.equal(findNodes(tree3, (n) => n.props.testID === "mobile-party-overflow-chip").length, 0);
      const feSlot = findNodes(tree3, (n) => n.props.testID === "mobile-party-slot-bot-fe")[0]!;
      (feSlot.props.onPress as () => void)();
      assert.deepEqual(opened[0], { assistantId: "bot-fe", tab: "messages" });

      // Mode C: 8 assistants -> strictly 4 visible + "+4" chip + searchable roster sheet
      host.reset();
      host.setDark(dark);
      opened.length = 0;
      const members8 = Array.from({ length: 8 }, (_, idx) =>
        makeMember(idx === 0 ? "main" : `bot-${idx}`, idx === 0 ? "小羊" : `助理${idx}`, {
          isMain: idx === 0,
          pinned: idx === 0,
          project: idx === 6 ? "mobile-hud" : `repo-${idx}`,
          role: idx === 6 ? "移动端动效" : "研发协作",
          unreadCount: idx === 6 ? 3 : 0,
          lastActiveAt: 10_000 - idx * 100,
        }),
      );
      const railProps8 = {
        palette: p,
        assistantName: "小羊",
        online: true,
        busy: false,
        urgentCount: 0,
        activeAssistantId: "main",
        renderMainAvatar: () => null,
        onOpenPhone: (o: { assistantId: string; tab?: string }) => opened.push(o),
        membersOverride: members8,
      };
      const tree8 = host.render(RenderRail, railProps8);
      assert.equal(findNodes(tree8, (n) => String(n.props.testID ?? "").startsWith("mobile-party-slot-")).length, 4);
      const overflowChip = findNodes(tree8, (n) => n.props.testID === "mobile-party-overflow-chip")[0]!;
      assert.ok(overflowChip);
      assert.equal(collectText([overflowChip]).trim(), "+4");
      assert.equal(findNodes(tree8, (n) => n.props.testID === "mobile-party-overflow-unread").length, 1);
      assert.equal(findNodes(tree8, (n) => n.props.testID === "mobile-party-roster-sheet").length, 0);

      (overflowChip.props.onPress as () => void)();
      const openTree = host.render(RenderRail, railProps8);
      assert.equal(findNodes(openTree, (n) => n.props.testID === "mobile-party-roster-sheet").length, 1);
      assertCleanCopy(`PartyRail-Roster dark=${dark}`, collectText(openTree));

      const searchInput = findNodes(openTree, (n) => n.props.testID === "mobile-party-roster-search")[0]!;
      (searchInput.props.onChangeText as (q: string) => void)("mobile-hud");
      const filteredTree = host.render(RenderRail, railProps8);
      const rows = findNodes(filteredTree, (n) => String(n.props.testID ?? "").startsWith("mobile-party-roster-row-"));
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.props.testID, "mobile-party-roster-row-bot-6");

      (rows[0]!.props.onPress as () => void)();
      assert.deepEqual(opened.at(-1), { assistantId: "bot-6", tab: "messages" });
      const closedAgain = host.render(RenderRail, railProps8);
      assert.equal(findNodes(closedAgain, (n) => n.props.testID === "mobile-party-roster-sheet").length, 0);
    }
  });

  test("3. Real compiled <ExperimentalAssistantHub /> renders clean single-row 52dp topbar (0 telemetry/party-rail bloat) and launches PhoneSheet with initialTab + initialAssistantId", async () => {
    useLive.setState({
      devices: { h1: { id: "h1", name: "Studio", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
      agents: { h1: [] },
    });
    useAssistant.setState({ items: [] });
    useMobileProjectBots.setState({ overview: null });
    useMobileBotCollaboration.setState({ activeRoomId: null, rooms: [], needsYou: null });
    const RenderHub = hubMod.ExperimentalAssistantHub as unknown as (props: Record<string, unknown>) => unknown;

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      phoneLaunchLog.length = 0;
      const hubProps = {
        palette: makePalette(dark),
        assistantName: "小羊",
        online: true,
        busy: false,
        busyLabel: null,
        renderCompanion: () => null,
        renderChatBody: () => null,
        renderComposer: () => null,
        onOpenPicker: () => {},
        onError: () => {},
        onSendFollowUp: async () => true,
      };
      const tree = host.render(RenderHub, hubProps);
      host.flushEffects();
      const headerRows = findNodes(
        tree,
        (n) => n.tag === "View" && flattenStyle(n.props.style).minHeight === 52 && flattenStyle(n.props.style).flexDirection === "row",
      );
      assert.equal(headerRows.length, 1, `dark=${dark}: clean single-row topbar must have minHeight=52dp`);
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-team-btn").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-hud-telemetry-strip").length, 0);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-party-hud-bar").length, 0);
      const hubText = collectText(tree);
      assert.ok(hubText.includes("小羊"), `dark=${dark}: hub header must display assistant name`);
      assertCleanCopy(`ExperimentalAssistantHub dark=${dark}`, hubText);

      const phoneEntryBtn = findNodes(tree, (n) => n.props.testID === "mobile-single-phone-entry-btn")[0]!;
      (phoneEntryBtn.props.onPress as () => void)();
      host.render(RenderHub, hubProps);
      host.flushEffects();
      await new Promise<void>((r) => setImmediate(r));
      host.render(RenderHub, hubProps);
      assert.ok(
        phoneLaunchLog.some((e) => e.visible === true && e.initialTab === "messages" && e.initialAssistantId === "main"),
        `dark=${dark}: expected MobileAssistantPhoneSheet launch with initialTab=messages`,
      );
    }
  });

  test("4. Real compiled <MobileOnboardingPhoneCard /> + one-shot phone launch handoff & tactile motion physics", () => {
    const RenderCard = onboardingPhoneMod.MobileOnboardingPhoneCard as unknown as (props: Record<string, unknown>) => unknown;
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      let opened = 0;
      let dismissed = 0;
      const tree = host.render(RenderCard, {
        palette: makePalette(dark),
        assistantName: "小羊",
        onOpenPhone: () => { opened += 1; },
        onDismiss: () => { dismissed += 1; },
      });
      const text = collectText(tree);
      assert.ok(text.includes("看看它的手机"));
      assert.ok(text.includes("外部消息") && text.includes("协作伙伴") && text.includes("手机装扮"));
      assert.ok(text.includes("稍后再看"));
      assertCleanCopy(`MobileOnboardingPhoneCard dark=${dark}`, text);

      const openBtn = findNodes(tree, (n) => n.props.testID === "mobile-onboarding-phone-open")[0]!;
      const dismissBtn = findNodes(tree, (n) => n.props.testID === "mobile-onboarding-phone-dismiss")[0]!;
      (openBtn.props.onPress as () => void)();
      (dismissBtn.props.onPress as () => void)();
      assert.equal(opened, 1);
      assert.equal(dismissed, 1);
    }

    onboardingPhoneMod.requestPendingMobilePhoneLaunch({ tab: "dressup", assistantId: "main" });
    assert.deepEqual(onboardingPhoneMod.consumePendingMobilePhoneLaunch(), { tab: "dressup", assistantId: "main" });
    assert.equal(onboardingPhoneMod.consumePendingMobilePhoneLaunch(), null);

    const tactile = motionMod.POCKET_SPRING.tactile;
    const hudSnap = motionMod.POCKET_SPRING.hudSnap;
    const zetaTactile = tactile.damping / (2 * Math.sqrt(tactile.stiffness * tactile.mass));
    const zetaHudSnap = hudSnap.damping / (2 * Math.sqrt(hudSnap.stiffness * hudSnap.mass));
    assert.ok(zetaTactile >= 0.9 && zetaTactile <= 1.15, `tactile damping ratio must be near-critical (got ${zetaTactile})`);
    assert.ok(zetaHudSnap >= 0.9 && zetaHudSnap <= 1.15, `hudSnap damping ratio must be near-critical (got ${zetaHudSnap})`);
    assert.equal(motionMod.resolveTactilePressScale(true, false), 0.96);
    assert.equal(motionMod.resolveTactilePressScale(true, true), 1);
    assert.equal(motionMod.resolveTactilePressScale(false, false), 1);
    assert.equal(motionMod.resolveTactilePressScale(true, false, 0.97), 0.97);
  });

  test("5. Refined native outer HUD palette passes mathematical WCAG AA (>= 4.5:1 text / >= 3.0:1 UI), and compiled Chrome / Hero / InlineAnchorStrip stay hairline & clean across Light & Dark", () => {
    const lightPal = chromeMod.resolveRadioHudPalette(false);
    const darkPal = chromeMod.resolveRadioHudPalette(true);

    // Harmonized Pocket pink Light/Dark surfaces (no jarring blue/sage/neon clash)
    assert.equal(lightPal.surface, "#FFF9FB");
    assert.equal(lightPal.plate, "#FFFFFF");
    assert.equal(lightPal.border, "#F1DFE6");
    assert.equal(lightPal.ink, "#261922");
    assert.equal(darkPal.surface, "#181216");
    assert.equal(darkPal.plate, "#20181E");
    assert.equal(darkPal.recessed, "#120D11");
    assert.equal(darkPal.border, "#342731");
    assert.equal(darkPal.ink, "#FAF2F6");
    assert.equal(darkPal.mutedInk, "#BEA8B5");

    const forbiddenGameOrClashHex = new Set(["#E2E9E4", "#172D31", "#D7FA4B", "#102629", "#FF7028", "#FF7EA8", "#C9B6F7"]);
    for (const pal of [lightPal, darkPal]) {
      const mode = pal.dark ? "dark" : "light";
      for (const [key, val] of Object.entries(pal)) {
        if (typeof val === "string") {
          assert.equal(forbiddenGameOrClashHex.has(val.toUpperCase()), false, `${mode}.${key} must not leak jarring game/pink hex (${val})`);
        }
      }
      const aaTextPairs: ReadonlyArray<[string, string, string]> = [
        ["ink on surface", pal.ink, pal.surface],
        ["ink on plate", pal.ink, pal.plate],
        ["ink on recessed", pal.ink, pal.recessed],
        ["mutedInk on surface", pal.mutedInk, pal.surface],
        ["mutedInk on plate", pal.mutedInk, pal.plate],
        ["mutedInk on recessed", pal.mutedInk, pal.recessed],
        ["telemetryInk on surface", pal.telemetryInk, pal.surface],
        ["telemetryInk on plate", pal.telemetryInk, pal.plate],
        ["telemetryInk on recessed", pal.telemetryInk, pal.recessed],
        ["acidLimeInk on acidLime", pal.acidLimeInk, pal.acidLime],
        ["signalOrangeInk on signalOrange", pal.signalOrangeInk, pal.signalOrange],
        ["signalCyanInk on signalCyan", pal.signalCyanInk, pal.signalCyan],
        ["amberInk on amber", pal.amberInk, pal.amber],
        ["signalCyanText on surface", pal.signalCyanText, pal.surface],
        ["signalCyanText on plate", pal.signalCyanText, pal.plate],
        ["acidLime on plate", pal.acidLime, pal.plate],
        ["signalOrange on plate", pal.signalOrange, pal.plate],
      ];
      for (const [label, fg, bg] of aaTextPairs) {
        const ratio = computeWcagContrastRatio(fg, bg);
        assert.ok(ratio >= 4.5, `WCAG AA TEXT FAIL (${mode}) ${label}: ${fg} on ${bg} = ${ratio.toFixed(2)}:1 (< 4.5:1)`);
      }
      for (const [tab, pipHex] of Object.entries(pal.channelPips)) {
        const ratio = computeWcagContrastRatio(pipHex, pal.plate);
        assert.ok(ratio >= 3.0, `WCAG UI FAIL (${mode}) channelPip.${tab}: ${pipHex} on ${pal.plate} = ${ratio.toFixed(2)}:1 (< 3.0:1)`);
        const softBg = pal.channelSoftBgs[tab as keyof typeof pal.channelSoftBgs];
        assert.ok(softBg && softBg.length > 0, `${mode}.channelSoftBgs.${tab} must define a soft category badge surface`);
        if (softBg.startsWith("#")) {
          const softRatio = computeWcagContrastRatio(pipHex, softBg);
          assert.ok(softRatio >= 3.0, `WCAG UI FAIL (${mode}) channelPip.${tab} on soft badge: ${pipHex} on ${softBg} = ${softRatio.toFixed(2)}:1 (< 3.0:1)`);
        }
      }
    }

    // Smartphone skins MUST stay strictly scoped to the Companion Smartphone and NEVER affect outer Hub chrome
    const prevGlobalSkin = useMobilePhoneSkins.getState().globalSkinId;
    useMobilePhoneSkins.getState().setGlobalSkin("midnight-bamboo");
    assert.deepEqual(chromeMod.resolveRadioHudPalette(false), lightPal, "changing phone skin must NEVER mutate light outer Hub palette");
    assert.deepEqual(chromeMod.resolveRadioHudPalette(true), darkPal, "changing phone skin must NEVER mutate dark outer Hub palette");
    useMobilePhoneSkins.getState().setGlobalSkin(prevGlobalSkin);

    const lightHud = partyRailMod.resolveMobileHudTokens({ dark: false });
    const darkHud = partyRailMod.resolveMobileHudTokens({ dark: true });
    assert.equal(lightHud.cardBg, "#FFF9FB");
    assert.equal(darkHud.cardBg, "#181216");

    const RenderHardFrame = chromeMod.TacticalHardFrame as unknown as (props: Record<string, unknown>) => unknown;
    const RenderStamp = chromeMod.TelemetryStamp as unknown as (props: Record<string, unknown>) => unknown;
    const RenderSlanted = chromeMod.SlantedAccentBar as unknown as (props: Record<string, unknown>) => unknown;
    const RenderTicket = chromeMod.PerforatedTicketHeader as unknown as (props: Record<string, unknown>) => unknown;
    const RenderKey = chromeMod.TacticalInstrumentKey as unknown as (props: Record<string, unknown>) => unknown;
    const RenderTelemetry = chromeMod.RadioTelemetryBar as unknown as (props: Record<string, unknown>) => unknown;
    const RenderHero = heroMod.PhoneAssistantHero as unknown as (props: Record<string, unknown>) => unknown;
    const RenderAnchorStrip = noticeMod.InlineAnchorStrip as unknown as (props: Record<string, unknown>) => unknown;

    for (const dark of [false, true]) {
      const pal = chromeMod.resolveRadioHudPalette(dark);
      host.reset();
      host.setDark(dark);

      // Clean 1px hairline card container (zero offset shadow plate, zero corner slash)
      const frameTree = host.render(RenderHardFrame, { dark, cornerSlash: true, testID: "chrome-frame", children: null });
      const frameNode = findNodes(frameTree, (n) => n.props.testID === "chrome-frame")[0]!;
      assert.equal(flattenStyle(frameNode.props.style).borderWidth, 1);
      assert.equal(findNodes(frameTree, (n) => flattenStyle(n.props.style).position === "absolute").length, 0);

      const stampTree = host.render(RenderStamp, { palette: pal, unitCode: "主助理", statusText: "在线", testID: "chrome-stamp" });
      assert.equal(collectText(stampTree), "主助理 · 在线");

      const slantTree = host.render(RenderSlanted, { color: pal.acidLime, stripeCount: 5 });
      assert.equal(findNodes(slantTree, (n) => n.tag === "View").length, 2);

      const ticketTree = host.render(RenderTicket, { palette: pal, tag: "共 4 位", title: "全部助理", rightMeta: "4 位匹配" });
      assertCleanCopy(`PerforatedTicketHeader dark=${dark}`, collectText(ticketTree));

      let keyPressed = 0;
      const keyTree = host.render(RenderKey, {
        palette: pal,
        icon: "bell-outline",
        accessibilityLabel: "提醒",
        testID: "chrome-key",
        active: true,
        alertColor: pal.signalOrange,
        alertDotTestID: "chrome-key-dot",
        reducedMotion: false,
        onPress: () => { keyPressed += 1; },
      });
      const keyBtn = findNodes(keyTree, (n) => n.props.testID === "chrome-key")[0]!;
      assert.equal(flattenStyle(keyBtn.props.style).borderWidth, 1);
      assert.equal(findNodes(keyTree, (n) => n.props.testID === "chrome-key-dot").length, 1);
      (keyBtn.props.onPress as () => void)();
      assert.equal(keyPressed, 1);

      const telTree = host.render(RenderTelemetry, {
        palette: pal,
        code: "LIVE",
        kind: "live",
        statusText: "随时待命",
        hostReadout: "1 台在线",
      });
      const telNode = findNodes(telTree, (n) => n.props.testID === "mobile-hud-telemetry-strip")[0]!;
      assert.equal(flattenStyle(telNode.props.style).borderWidth, 1);
      assert.equal(findNodes(telTree, (n) => flattenStyle(n.props.style).position === "absolute").length, 0, "telemetry bar must have zero corner reticle ticks");
      const telText = collectText(telTree);
      assert.ok(telText.includes("在线") && telText.includes("随时待命") && telText.includes("1 台在线"));
      assertCleanCopy(`RadioTelemetryBar dark=${dark}`, telText);

      // Clean PhoneAssistantHero: zero 2px heavy frame, zero CH/01 watermark, zero corner ticks
      host.reset();
      host.setDark(dark);
      const heroTree = host.render(RenderHero, {
        name: "小羊",
        status: "随时待命",
        workspace: "工作空间",
        active: true,
        compact: false,
        renderCompanion: () => null,
      });
      assert.equal(findNodes(heroTree, (n) => n.props.testID === "assistant-hero").length, 1);
      assert.equal(collectText(heroTree).includes("CH/01"), false);
      const heavyHeroFrames = findNodes(heroTree, (n) => {
        const st = flattenStyle(n.props.style);
        return (typeof st.borderWidth === "number" && st.borderWidth >= 2) || (typeof st.borderTopWidth === "number" && st.borderTopWidth >= 2);
      });
      assert.equal(heavyHeroFrames.length, 0, `dark=${dark}: PhoneAssistantHero must have zero 2px+ heavy frames or reticle ticks`);

      // Clean InlineAnchorStrip (notice.tsx): 8dp radius, 1px hairline border, ZERO position:absolute
      host.reset();
      host.setDark(dark);
      const clickedAnchors: string[] = [];
      const anchorTree = host.render(RenderAnchorStrip, {
        anchors: [
          { id: "a1", label: "发布流水线", channel: "terminal", targetKind: "agent", targetId: "h1/a1", status: "running" },
          { id: "a2", label: "发版任务", targetKind: "task", targetId: "t1", status: "urgent" },
        ],
        onSelectAnchor: (a: { id: string }) => clickedAnchors.push(a.id),
      });
      assert.equal(
        findNodes(anchorTree, (n) => flattenStyle(n.props.style).position === "absolute").length,
        0,
        `dark=${dark}: InlineAnchorStrip must have ZERO position:absolute`,
      );
      const anchorBtn1 = findNodes(anchorTree, (n) => n.props.testID === "mobile-inline-anchor-a1")[0]!;
      const anchorStyle1 = flattenStyle(anchorBtn1.props.style);
      assert.equal(anchorStyle1.borderRadius, 8, `dark=${dark}: InlineAnchorStrip badge must have 8dp radius`);
      assert.equal(anchorStyle1.borderWidth, 1, `dark=${dark}: InlineAnchorStrip badge must have 1px hairline border`);
      assert.equal(anchorStyle1.borderBottomWidth, undefined, `dark=${dark}: InlineAnchorStrip badge must NOT have comic bottom slab`);
      (anchorBtn1.props.onPress as () => void)();
      assert.deepEqual(clickedAnchors, ["a1"]);
      assertCleanCopy(`InlineAnchorStrip dark=${dark}`, collectText(anchorTree));
    }

    const renderedSamples = [
      hubMod.resolveExperimentalAssistantStatusLine({ online: true, busy: false, workingCount: 0 }),
      hubMod.resolveExperimentalAssistantStatusLine({ online: true, busy: true, busyLabel: "正在查日志", workingCount: 2 }),
      hubMod.resolveExperimentalAssistantStatusLine({ online: false, busy: false, workingCount: 0 }),
    ];
    for (const text of renderedSamples) {
      assertCleanCopy("mobile-hud-runtime", text);
    }
  });
});
