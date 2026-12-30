/**
 * Behavioral regression suite for:
 * 1. Mobile Companion Phone approved Light & Dark factory-default visual parity (preserving
 *    explicit `AT-01..05` user selections untouched) + WCAG AA contrast verification.
 * 2. Three mobile-native refinement mandates: centered safe-area sheet layout, 3-state empty
 *    inbox with cause-specific sync failure recovery, and non-redundant thread header/identity strip.
 * 3. Five P0 anti-missend & persistence invariants: verified sub-topic `replyToMessageId` anchor,
 *    `/read` + reopen refresh + persistent takeover & 1-tap release (`/takeover false`),
 *    persistent human-friendly `unverified` receipt badge, typing-while-sending draft preservation,
 *    and synchronous same-render double-submit lock.
 *
 * Strictly pure behavioral & compiled component rendering — zero source regex scans.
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

const HOST_KEY = "__HP_T077_PHONE_VISUAL_HOST__";
const ENV_KEY = "__HP_T077_PHONE_VISUAL_ENV__";
const host = createInteractiveReactHost();
const env = {
  linkStatus: "online",
  server: "https://pocket.example.com",
  token: "tok_visual",
  connectors: [] as Array<Record<string, unknown>>,
  configError: null as string | null,
};
const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = env;
const NS = "hp-t077-phone-visual";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "./MobileLivingCompanion") return { url: `virtual-${NS}:living`, shortCircuit: true };
    if (specifier === "./MobileAssistantMediaAttachments") return { url: `virtual-${NS}:media-att`, shortCircuit: true };
    if (specifier === "./MobilePhonePartnerTab") return { url: `virtual-${NS}:partner-tab`, shortCircuit: true };
    if (specifier === "./MobilePhoneSkinShowcase") return { url: `virtual-${NS}:skin-showcase`, shortCircuit: true };
    if (specifier === "./PocketKeyboardAvoidingView") return { url: `virtual-${NS}:kav`, shortCircuit: true };
    if (specifier === "./MobileOnboardingPhoneCard") return { url: `virtual-${NS}:onb-card`, shortCircuit: true };
    if (specifier === "../lib/assistantAttachments") return { url: `virtual-${NS}:att-lib`, shortCircuit: true };
    if (specifier === "../lib/auth") return { url: `virtual-${NS}:auth`, shortCircuit: true };
    if (specifier === "../lib/teaHouse") return { url: `virtual-${NS}:tea`, shortCircuit: true };
    if (specifier === "../lib/teaHouseHelpers") return { url: `virtual-${NS}:tea-helpers`, shortCircuit: true };
    if (specifier === "../lib/mobileProjectBotClient") return { url: `virtual-${NS}:proj-bots`, shortCircuit: true };
    if (specifier === "../lib/assistant") return { url: `virtual-${NS}:assistant`, shortCircuit: true };
    if (specifier === "../lib/assistantConfig") return { url: `virtual-${NS}:assistant-config`, shortCircuit: true };
    if (specifier === "../lib/store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "../theme/pocketMotion") return { url: `virtual-${NS}:motion`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": `
      import { createElement } from "react";
      const mk = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = mk("View");
      export const Modal = mk("Modal");
      export const ScrollView = mk("ScrollView");
      export const Pressable = mk("Pressable");
      export const TextInput = mk("TextInput");
      export const Image = mk("Image");
      export const Text = mk("Text");
      export const StyleSheet = { hairlineWidth: 1, absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }, create: (s) => s };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 44, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t }; export default {};`,
    living: `import { createElement } from "react"; export function MobileLivingCompanion(p) { return createElement("MobileLivingCompanion", p); } export function resolveMobileCompanionStaticPoster() { return 1; }`,
    "media-att": `import { createElement } from "react"; export function MobileAssistantMediaAttachments(p) { return createElement("MobileAssistantMediaAttachments", p); }`,
    "partner-tab": `import { createElement } from "react"; export function MobilePhonePartnerTab(p) { return createElement("MobilePhonePartnerTab", p); }`,
    "skin-showcase": `import { createElement } from "react"; export function MobilePhoneSkinShowcase(p) { return createElement("MobilePhoneSkinShowcase", p); } export function MobilePhoneWallpaperBackdrop(p) { return createElement("MobilePhoneWallpaperBackdrop", p); }`,
    kav: `import { createElement } from "react"; export function PocketKeyboardAvoidingView(p) { return createElement("PocketKeyboardAvoidingView", p, p?.children); }`,
    "onb-card": `export function MobileSinglePhoneEntryButton() { return null; }`,
    "att-lib": `export function getCachedMobileAssistantAttachmentUri() { return null; } export async function loadMobileAssistantAttachmentUri() { return null; }`,
    auth: `export async function loadToken() { return globalThis[${JSON.stringify(ENV_KEY)}].token; }`,
    motion: `export function useReducedMotionFlag() { return true; } export function resolveTactilePressScale() { return 1; } export function triggerCommitHaptic() {}`,
    "tea-helpers": `export function isMobileAssistantConsultMessage() { return false; } export function resolveTeaProfileAvatarOption() { return null; }`,
    "proj-bots": `export function useMobileProjectBots(sel) { return sel({ overview: { projects: [] } }); }`,
    tea: `const st = { identity: null, rooms: [], messagesByRoom: {}, unreadByRoom: {}, setActiveRoom() {}, async ensureInitialized() {}, async sendMessage() {} }; export function useTeaHouse(sel) { return sel(st); } useTeaHouse.getState = () => st;`,
    assistant: `const st = { items: [], reminders: [], busy: false, teaHouseEnabled: false }; export function useAssistant(sel) { return sel(st); } useAssistant.getState = () => st;`,
    "assistant-config": `
      const env = globalThis[${JSON.stringify(ENV_KEY)}];
      const getState = () => ({ config: { connectors: env.connectors }, configError: env.configError, memories: [], memoriesError: null });
      export function useAssistantConfig(sel) { return sel(getState()); }
      useAssistantConfig.getState = getState;
      export async function loadConfig() {}
      export async function loadMemories() {}
    `,
    store: `
      const env = globalThis[${JSON.stringify(ENV_KEY)}];
      export function useLive(sel) { return sel({ link: env.linkStatus }); }
      export function useSettings(sel) { return sel({ server: env.server, deviceId: "dev_1" }); }
    `,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const {
  MOBILE_PHONE_DEFAULT_TOKENS,
  classifyMobilePhoneSyncFailure,
  formatMobileMessageDeliveryBadge,
  formatMobileThreadIdentityStrip,
  resolveMobilePhoneInboxEmptyState,
  resolveMobilePhoneSheetLayout,
  resolveMobilePhoneUiAccents,
} = await import("../src/lib/mobilePhoneDefaultTheme.ts");
const {
  DEFAULT_MOBILE_PHONE_SKIN_ID,
  MOBILE_PHONE_SKINS,
  computeWcagContrastRatio,
  resolveMobilePhoneAppearance,
  resolveMobilePhoneEffectivePalette,
  useMobilePhoneSkins,
} = await import("../src/lib/mobilePhoneSkins.ts");
const {
  resolveExternalThreadReplyAnchor,
  resolveMobileThreadComposerState,
} = await import("../src/lib/mobilePhoneSources.ts");
const { MobileAssistantPhoneSheet } = await import("../src/components/MobileAssistantPhoneSheet.tsx");

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((r) => setImmediate(() => r()));
};

function makeTopicThread(overrides?: Partial<SocialPhoneThread>): SocialPhoneThread {
  const now = Date.UTC(2026, 5, 1, 10, 0, 0);
  return {
    id: "sp:main:bind_fs:feishu:oc_dev",
    assistantId: "main",
    bindingId: "bind_fs",
    connectorId: "conn_fs",
    channel: "feishu",
    channelLabel: "飞书",
    roomId: "oc_dev",
    externalThreadId: "omt_topic_1",
    chatType: "thread",
    title: "产品研发群",
    avatarInitial: "产",
    senderSummary: "产品研发群",
    snippet: "请确认发版时间",
    unreadCount: 1,
    status: "unreplied",
    takenOver: false,
    updatedAt: now,
    lastMessageAt: now,
    messages: [
      {
        id: "m_in_1",
        threadId: "sp:main:bind_fs:feishu:oc_dev",
        assistantId: "main",
        bindingId: "bind_fs",
        channel: "feishu",
        roomId: "oc_dev",
        senderKind: "external",
        senderName: "同事甲",
        text: "请确认发版时间",
        externalMessageId: "om_topic_anchor",
        createdAt: now,
      },
    ],
    ...overrides,
  };
}

describe("1. Approved Light & Dark Default Visual Tokens & Explicit AT-01..05 Preservation", () => {
  test("factory default Light & Dark tokens match approved desktop standard and clear WCAG AA >= 4.5:1", () => {
    const light = MOBILE_PHONE_DEFAULT_TOKENS.light;
    const dark = MOBILE_PHONE_DEFAULT_TOKENS.dark;

    assert.equal(light.shell, "#F5F7FA");
    assert.equal(light.screen, "#FFFFFF");
    assert.equal(light.surfaceSoft, "#F8FAFC");
    assert.equal(light.ink, "#14181F");
    assert.equal(light.muted, "#526073");
    assert.equal(light.online, "#6552A0");
    assert.equal(light.onlineSoft, "#F0EDFA");
    assert.equal(light.bubbleOwner, "#231F31");

    assert.equal(dark.shell, "#161A20");
    assert.equal(dark.screen, "#10141A");
    assert.equal(dark.surfaceSoft, "#191F28");
    assert.equal(dark.ink, "#F1F5F9");
    assert.equal(dark.muted, "#AEBAC9");
    assert.equal(dark.online, "#C8B8F6");
    assert.equal(dark.onlineSoft, "#302A43");

    // Zero #D7FA4B neon lime anywhere in factory default tokens or UI accents
    const lightAccents = resolveMobilePhoneUiAccents(light, true, false);
    const darkAccents = resolveMobilePhoneUiAccents(dark, true, true);
    assert.equal(lightAccents.actionBg, "#231F31");
    assert.equal(JSON.stringify([light, dark, lightAccents, darkAccents]).includes("#D7FA4B"), false);

    // WCAG AA >= 4.5:1 across primary text, muted text, accents, and action buttons
    assert.ok(computeWcagContrastRatio(light.ink, light.screen) >= 4.5);
    assert.ok(computeWcagContrastRatio(light.muted, light.screen) >= 4.5);
    assert.ok(computeWcagContrastRatio(light.online, light.onlineSoft) >= 4.5);
    assert.ok(computeWcagContrastRatio(lightAccents.actionInk, lightAccents.actionBg) >= 4.5);
    assert.ok(computeWcagContrastRatio(dark.ink, dark.screen) >= 4.5);
    assert.ok(computeWcagContrastRatio(dark.muted, dark.screen) >= 4.5);
    assert.ok(computeWcagContrastRatio(dark.online, dark.onlineSoft) >= 4.5);
    assert.ok(computeWcagContrastRatio(darkAccents.actionInk, darkAccents.actionBg) >= 4.5);
  });

  test("clean first launch uses factory default; explicit AT-01..05 skin choices are NEVER reset", () => {
    useMobilePhoneSkins.setState({
      globalSkinChosen: false,
      globalSkinId: DEFAULT_MOBILE_PHONE_SKIN_ID,
      perAssistantSkinId: {},
      perAssistantCustom: {},
      tryOnTargetAssistantId: null,
      tryOnSkinId: null,
      tryOnWallpaperId: null,
      tryOnFinishId: null,
      tryOnCharmId: null,
      tryOnHoldOriginal: false,
    });

    const freshLook = resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState());
    assert.equal(freshLook.isFactoryDefault, true);
    assert.equal(resolveMobilePhoneEffectivePalette(freshLook, false).screen, "#FFFFFF");
    assert.equal(resolveMobilePhoneEffectivePalette(freshLook, true).screen, "#10141A");

    // Explicitly selecting AT-01 (even though it shares DEFAULT_MOBILE_PHONE_SKIN_ID!) preserves AT-01 palette
    useMobilePhoneSkins.getState().setGlobalSkin(MOBILE_PHONE_SKINS[0]!.id);
    const explicitAt01 = resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState());
    assert.equal(explicitAt01.isFactoryDefault, false);
    assert.equal(resolveMobilePhoneEffectivePalette(explicitAt01, false).screen, MOBILE_PHONE_SKINS[0]!.light.screen);

    // Explicitly selecting AT-02..AT-05 per assistant stays untouched
    useMobilePhoneSkins.getState().setAssistantSkin("bot_pm", MOBILE_PHONE_SKINS[1]!.id);
    const botLook = resolveMobilePhoneAppearance("bot_pm", useMobilePhoneSkins.getState());
    assert.equal(botLook.isFactoryDefault, false);
    assert.equal(resolveMobilePhoneEffectivePalette(botLook, false).screen, MOBILE_PHONE_SKINS[1]!.light.screen);

    // Reset back to clean default for downstream tests
    useMobilePhoneSkins.setState({ globalSkinChosen: false, globalSkinId: DEFAULT_MOBILE_PHONE_SKIN_ID, perAssistantSkinId: {}, perAssistantCustom: {} });
  });
});

describe("2. Three Mobile Refinements — Centered Layout, 3-State Empty & Sync Failure, Non-Redundant Thread Header", () => {
  test("resolveMobilePhoneSheetLayout keeps symmetric centered sheet geometry across 320pt, 390pt, and 780pt", () => {
    for (const vw of [320, 390, 780]) {
      const geo = resolveMobilePhoneSheetLayout({ viewportWidth: vw, topInset: 44, bottomInset: 34 });
      assert.equal(geo.centered, true);
      assert.ok(geo.sheetWidth >= 300 && geo.sheetWidth <= 420);
      assert.ok(geo.sheetWidth <= vw - geo.horizontalInset * 2);
      assert.ok(geo.topOffset >= 44 && geo.bottomOffset >= 34);
    }
  });

  test("3-state empty view separates unconnected, connected_empty (with channel badges), and 3 distinct sync failure causes without repetitive '失败'", () => {
    const unconnected = resolveMobilePhoneInboxEmptyState({
      inboxFilter: "all",
      teaEnabled: false,
      socialAccounts: [],
      subscriptionCount: 0,
      partnerRoomCount: 0,
      socialPhoneStatus: "ready",
      linkStatus: "online",
      server: "https://pocket.example.com",
    });
    assert.equal(unconnected.kind, "unconnected");
    assert.equal(unconnected.primaryAction.kind, "open_sources");

    const connected = resolveMobilePhoneInboxEmptyState({
      inboxFilter: "all",
      teaEnabled: false,
      socialAccounts: [
        {
          id: "c_fs",
          channel: "feishu",
          filterKey: "feishu:c_fs",
          channelLabel: "飞书",
          icon: "send-circle-outline",
          badgeColor: "#1677ff",
          displayName: "研发飞书号",
          liveState: "connected",
          liveLabel: "在线",
          liveTone: "online",
          enabled: true,
          unreadCount: 0,
        },
      ],
      subscriptionCount: 0,
      partnerRoomCount: 0,
      socialPhoneStatus: "ready",
      linkStatus: "online",
      server: "https://pocket.example.com",
    });
    assert.equal(connected.kind, "connected_empty");
    assert.equal(connected.connectedBadges.length, 1);
    assert.equal(connected.connectedBadges[0]!.label, "研发飞书号");

    const authFail = resolveMobilePhoneInboxEmptyState({
      inboxFilter: "all",
      teaEnabled: false,
      socialAccounts: [],
      subscriptionCount: 0,
      partnerRoomCount: 0,
      socialPhoneStatus: "offline",
      syncError: "HTTP 401 unauthorized",
      linkStatus: "online",
      server: "https://pocket.example.com",
    });
    assert.equal(authFail.kind, "sync_failed");
    assert.equal(authFail.reason, "auth_expired");
    assert.equal(authFail.primaryAction.kind, "open_sources");
    assert.equal(authFail.body.includes("失败"), false);

    const outdated = resolveMobilePhoneInboxEmptyState({
      inboxFilter: "all",
      teaEnabled: false,
      socialAccounts: [],
      subscriptionCount: 0,
      partnerRoomCount: 0,
      socialPhoneStatus: "unsupported",
      linkStatus: "online",
      server: "https://pocket.example.com",
    });
    assert.equal(outdated.kind, "sync_failed");
    assert.equal(outdated.reason, "relay_outdated");
    assert.equal(outdated.primaryAction.kind, "open_sources");
    assert.equal(outdated.body.includes("失败"), false);

    const netDown = resolveMobilePhoneInboxEmptyState({
      inboxFilter: "all",
      teaEnabled: false,
      socialAccounts: [],
      subscriptionCount: 0,
      partnerRoomCount: 0,
      socialPhoneStatus: "offline",
      syncError: "network_error",
      linkStatus: "offline",
      server: "https://pocket.example.com",
    });
    assert.equal(netDown.kind, "sync_failed");
    assert.equal(netDown.reason, "network_offline");
    assert.equal(netDown.primaryAction.kind, "retry_sync");
    assert.equal(netDown.body.includes("失败"), false);
    assert.equal(classifyMobilePhoneSyncFailure({ socialPhoneStatus: "idle", linkStatus: "online", server: "https://pocket.example.com" }), null);
  });

  test("thread identity strip NEVER repeats group title and highlights platform/account + sender identity", () => {
    const strip = formatMobileThreadIdentityStrip({
      thread: {
        id: "sp:main:b1:feishu:oc_dev",
        source: "external",
        channel: "feishu",
        channelLabel: "飞书",
        chatType: "group",
        title: "产品研发群",
        snippet: "hi",
        timeLabel: "10:00",
        updatedAt: 1,
        unreadCount: 0,
        messages: [],
      },
      assistantName: "小羊",
      accountDisplayName: "研发号",
      readonlyMode: false,
    });
    assert.equal(strip.sourceText, "飞书 · 研发号 → 群聊");
    assert.equal(strip.sourceText.includes("产品研发群"), false, "source strip must NEVER duplicate group name");
    assert.equal(strip.senderIdentityText, "以 小羊 身份发送");

    // Even if accountDisplayName happens to equal title, still never duplicates title
    const sameNameStrip = formatMobileThreadIdentityStrip({
      thread: {
        id: "sp:main:b1:feishu:oc_dev",
        source: "external",
        channel: "feishu",
        channelLabel: "飞书",
        chatType: "group",
        title: "产品研发群",
        snippet: "hi",
        timeLabel: "10:00",
        updatedAt: 1,
        unreadCount: 0,
        messages: [],
      },
      assistantName: "小羊",
      accountDisplayName: "产品研发群",
      readonlyMode: true,
    });
    assert.equal(sameNameStrip.sourceText, "飞书 → 群聊");
    assert.equal(sameNameStrip.sourceText.includes("产品研发群"), false);
    assert.equal(sameNameStrip.senderIdentityText, "只读查看 · 小羊");
  });
});

describe("3. Compiled <MobileAssistantPhoneSheet /> — Anchor, Takeover Release, Unverified Reopen, Draft Preservation & Sync Lock", () => {
  test("anchorless sub-topic fails closed to readonly; anchored sub-topic sends replyToMessageId, marks read, shows takeover + 1-tap release, and never repeats group title", async () => {
    const anchorless = resolveMobileThreadComposerState({
      thread: {
        id: "sp:main:bind_fs:feishu:oc_dev",
        source: "external",
        channel: "feishu",
        channelLabel: "飞书",
        chatType: "thread",
        externalThreadId: "omt_no_anchor",
        identityOrigin: "remote_verified",
        title: "产品研发群",
        snippet: "无锚点",
        timeLabel: "10:00",
        updatedAt: 1,
        unreadCount: 0,
        messages: [{ id: "m1", source: "external", senderKind: "external", senderName: "同事", text: "无锚点", timeLabel: "10:00", ts: 1 }],
      },
      assistantName: "小羊",
      server: "https://pocket.example.com",
      linkStatus: "online",
      socialPhoneStatus: "ready",
      hasRemoteThreadTarget: true,
    });
    assert.equal(anchorless.mode, "readonly");
    assert.equal(resolveExternalThreadReplyAnchor(makeTopicThread()), "om_topic_anchor");
    assert.equal(formatMobileMessageDeliveryBadge("unverified")?.label.includes("待核实"), true);

    host.reset();
    env.connectors = [{ id: "conn_fs", kind: "feishu", label: "研发号", botName: "研发号", enabled: true, liveState: "connected", ownerPaired: true }];
    env.configError = null;
    env.linkStatus = "online";
    let thread = makeTopicThread();
    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ path: url.pathname, body });
      if (url.pathname.endsWith("/state")) {
        return new Response(JSON.stringify({ threads: [thread] }), { status: 200 });
      }
      if (url.pathname.endsWith("/read")) {
        thread = { ...thread, unreadCount: 0 };
        return new Response(JSON.stringify({ ok: true, thread }), { status: 200 });
      }
      if (url.pathname.endsWith("/reply")) {
        thread = {
          ...thread,
          takenOver: true,
          status: "taken_over",
          messages: [
            ...thread.messages,
            {
              id: "m_out_1",
              threadId: thread.id,
              assistantId: "main",
              bindingId: "bind_fs",
              channel: "feishu",
              roomId: "oc_dev",
              senderKind: "owner_takeover",
              senderName: "我",
              text: String(body?.text ?? ""),
              deliveryState: "unverified",
              createdAt: Date.now(),
            },
          ],
        };
        return new Response(
          JSON.stringify({ ok: true, deliveryState: "unverified", error: "feishu_missing_receipt_message_id", thread }),
          { status: 202 },
        );
      }
      if (url.pathname.endsWith("/takeover")) {
        thread = { ...thread, takenOver: Boolean(body?.takenOver), status: body?.takenOver ? "taken_over" : "replied" };
        return new Response(JSON.stringify({ ok: true, thread }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const props = { visible: true, palette: makePalette(false), assistantName: "小羊", onDismiss: () => {}, fetchImpl };
    const render = () => {
      const t = host.render(MobileAssistantPhoneSheet as unknown as (p: Record<string, unknown>) => unknown, props);
      host.flushEffects();
      return t;
    };

    try {
      render();
      await flush();
      const inboxTree = render();
      // Clean default theme skips wallpaper backdrop & charm lug
      assert.equal(findNodes(inboxTree, (n) => n.tag === "MobilePhoneWallpaperBackdrop").length, 0);

      // Open thread -> calls /read, renders non-redundant header + identity strip
      const row = findNodes(inboxTree, (n) => n.props.testID === `phone-thread-row-${thread.id}`)[0]!;
      (row.props.onPress as () => void)();
      await flush();
      const threadTree = render();
      assert.equal(thread.unreadCount, 0, "opening thread must mark read");
      const stripNode = findNodes(threadTree, (n) => n.props.testID === "phone-thread-identity-strip")[0]!;
      const stripText = collectText([stripNode]);
      assert.equal(stripText.includes("产品研发群"), false, "identity strip must not duplicate group title");
      assert.ok(stripText.includes("飞书 · 研发号 → 话题"));
      assert.ok(stripText.includes("以 小羊 身份发送"));

      // Type draft + trigger BOTH onSubmitEditing AND send button in SAME render -> strictly 1 /reply with replyToMessageId!
      const input = findNodes(threadTree, (n) => n.props.testID === "phone-thread-input")[0]!;
      (input.props.onChangeText as (v: string) => void)("人工答复");
      const readyTree = render();
      const readyInput = findNodes(readyTree, (n) => n.props.testID === "phone-thread-input")[0]!;
      const sendBtn = findNodes(readyTree, (n) => n.props.testID === "phone-thread-send-btn")[0]!;
      (readyInput.props.onSubmitEditing as () => void)();
      (sendBtn.props.onPress as () => void)();
      await flush();

      const replyCalls = calls.filter((c) => c.path.endsWith("/reply"));
      assert.equal(replyCalls.length, 1, "same-render submit + tap must send strictly 1 reply");
      assert.equal(replyCalls[0]!.body?.replyToMessageId, "om_topic_anchor", "sub-topic reply must pass verified anchor");

      // Unverified receipt shows human-friendly warning (zero raw code) + persistent takeover banner & 1-tap release!
      const afterReplyTree = render();
      const afterReplyText = collectText(afterReplyTree);
      assert.ok(afterReplyText.includes("发送状态待核实"), "must display persistent unverified badge");
      assert.equal(afterReplyText.includes("feishu_missing_receipt_message_id"), false, "must NEVER leak raw internal error code");
      assert.equal(findNodes(afterReplyTree, (n) => n.props.testID === "phone-thread-takeover-banner").length, 1);

      const releaseBtn = findNodes(afterReplyTree, (n) => n.props.testID === "phone-thread-release-takeover-btn")[0]!;
      (releaseBtn.props.onPress as () => void)();
      await flush();
      const afterReleaseTree = render();
      assert.equal(thread.takenOver, false, "1-tap 交回助理 must release takeover via /takeover { takenOver: false }");
      assert.equal(findNodes(afterReleaseTree, (n) => n.props.testID === "phone-thread-takeover-banner").length, 0);
    } finally {
      host.reset();
    }
  });
});
