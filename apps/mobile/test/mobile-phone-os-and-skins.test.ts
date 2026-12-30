/**
 * Deterministic unit & contract tests for Mobile Companion Smartphone OS:
 * - WCAG AA mathematical contrast verification across all 5 skins x Light & Dark + Signal tokens
 * - Hardware frame finishes (`MOBILE_PHONE_FINISHES`) & `tryOnFinishId` scoped try-on state machine
 * - Partner E2EE vs External IM thread & send isolation + empty-text attachment preservation
 * - Scoped Journal privacy boundary (non-main assistants never leak main memories) + rationale/quotes
 * - Pure-data catalog emoji-free runtime contracts (pure behavioral imports, zero static source scans)
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantConnectorConfig, AssistantItem, AssistantMemoryNode, TeaDecryptedMessage, TeaRoomSummary } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_PHONE_OS_HOST__";
const ROUTER_LOG_KEY = "__HP_MOBILE_PHONE_OS_ROUTER__";
const host = createInteractiveReactHost();
const routerLog: string[] = [];
const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ROUTER_LOG_KEY] = routerLog;
const NS = "hp-mobile-phone-os-render";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "./MobileLivingCompanion") return { url: `virtual-${NS}:living-companion`, shortCircuit: true };
    if (specifier === "./MobileAssistantMediaAttachments") return { url: `virtual-${NS}:media-att`, shortCircuit: true };
    if (specifier === "./MobilePhonePartnerTab") return { url: `virtual-${NS}:partner-tab`, shortCircuit: true };
    if (specifier === "./MobilePhoneSkinShowcase") return { url: `virtual-${NS}:skin-showcase`, shortCircuit: true };
    if (specifier === "./PocketKeyboardAvoidingView") return { url: `virtual-${NS}:kav`, shortCircuit: true };
    if (specifier === "./MobileOnboardingPhoneCard") return { url: `virtual-${NS}:onb-phone-card`, shortCircuit: true };
    if (specifier === "../lib/filePreview") return { url: `virtual-${NS}:file-preview`, shortCircuit: true };
    if (specifier === "../lib/assistantAttachments") return { url: `virtual-${NS}:att-lib`, shortCircuit: true };
    if (specifier === "../lib/auth") return { url: `virtual-${NS}:auth`, shortCircuit: true };
    if (specifier === "../lib/teaHouse") return { url: `virtual-${NS}:tea-house`, shortCircuit: true };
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
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Modal = makeHost("Modal");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Image = makeHost("Image");
      export const Text = makeHost("Text");
      export const StyleSheet = { hairlineWidth: 1, absoluteFill: {}, create: (s) => s };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 44, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t }; export default {};`,
    "expo-router": `export const router = { push(p) { globalThis[${JSON.stringify(ROUTER_LOG_KEY)}].push(String(p)); } };`,
    "living-companion": `import { createElement } from "react"; export function MobileLivingCompanion(props) { return createElement("MobileLivingCompanion", props); } export function resolveMobileCompanionStaticPoster() { return 1; }`,
    "media-att": `import { createElement } from "react"; export function MobileAssistantMediaAttachments(props) { return createElement("MobileAssistantMediaAttachments", props); } export function formatMobileMediaDuration() { return null; }`,
    "partner-tab": `import { createElement } from "react"; export function MobilePhonePartnerTab(props) { return createElement("MobilePhonePartnerTab", { testID: "phone-partner-tab-view", ...props }); }`,
    "skin-showcase": `import { createElement } from "react"; export function MobilePhoneSkinShowcase(props) { return createElement("MobilePhoneSkinShowcase", { testID: "phone-dressup-studio", ...props }); } export function MobilePhoneWallpaperBackdrop() { return null; }`,
    kav: `import { createElement } from "react"; export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props?.children); }`,
    "onb-phone-card": `export function MobileSinglePhoneEntryButton() { return null; }`,
    "file-preview": `export function formatMobileByteSize(n) { return n ? String(n) + " B" : ""; }`,
    "att-lib": `export function getCachedMobileAssistantAttachmentUri() { return null; } export async function loadMobileAssistantAttachmentUri() { return null; }`,
    auth: `export async function loadToken() { return "tok"; }`,
    motion: `export function useReducedMotionFlag() { return true; } export function resolveTactilePressScale() { return 1; } export function triggerCommitHaptic() {}`,
    "tea-helpers": `export function isMobileAssistantConsultMessage() { return false; } export function resolveTeaProfileAvatarOption() { return null; }`,
    "proj-bots": `export function useMobileProjectBots(sel) { return sel({ overview: { projects: [{ bot: { projectId: "bot_qa", name: "质检伙伴", soulSummary: "回归把关", memorySummary: "只看测试" } }] } }); }`,
    "tea-house": `
      const st = { identity: { identityId: "self" }, rooms: [], messagesByRoom: {}, unreadByRoom: {}, setActiveRoom() {}, async ensureInitialized() {}, async sendMessage() {} };
      export function useTeaHouse(sel) { return sel(st); }
      useTeaHouse.getState = () => st;
    `,
    assistant: `
      const st = {
        items: [
          { id: "fs_1", ts: 1700000030000, role: "user", text: "发版群确认好了", origin: { channel: "feishu", chatType: "group", threadId: "fs_g1", connectorId: "c_fs", sender: "发版大群" } },
          { id: "n_1", ts: 1700000020000, role: "notice", text: "今日简报：移动端门禁全绿" },
        ],
        reminders: [],
        busy: false,
        teaHouseEnabled: false,
      };
      export function useAssistant(sel) { return sel(st); }
      useAssistant.setState = (patch) => Object.assign(st, patch);
      useAssistant.getState = () => st;
    `,
    "assistant-config": `
      const st = {
        config: {
          connectors: [
            { id: "c_fs", kind: "feishu", label: "飞书工作群", botName: "小羊飞书", enabled: true, liveState: "connected", ownerPaired: true },
            { id: "c_rss", kind: "rss", label: "科技早报", enabled: true, pollIntervalMin: 60 },
          ],
        },
        configError: null,
        memories: [],
        memoriesError: null,
      };
      export function useAssistantConfig(sel) { return sel(st); }
      useAssistantConfig.getState = () => st;
      export async function loadConfig() {}
      export async function loadMemories() {}
    `,
    store: `
      const live = { link: "online" };
      const settings = { server: "https://pocket.example.com", deviceId: "dev_1" };
      export function useLive(sel) { return sel(live); }
      export function useSettings(sel) { return sel(settings); }
    `,
  },
});

const {
  DEFAULT_MOBILE_PHONE_SKIN_ID,
  MOBILE_PHONE_CHARMS,
  MOBILE_PHONE_FINISHES,
  MOBILE_PHONE_SIGNALS,
  MOBILE_PHONE_SKINS,
  MOBILE_PHONE_WALLPAPERS,
  computeWcagContrastRatio,
  countUnreadByChannel,
  deriveMobileExternalThreads,
  deriveMobileJournalEntries,
  deriveMobilePartnerThreads,
  filterMobilePhoneThreads,
  formatAssistantSeatCode,
  formatAttachmentSnippet,
  formatJournalDateSpine,
  mergeMobilePhoneThreads,
  planMobilePhoneSend,
  resolveMobilePhoneAppearance,
  resolveMobilePhoneEffectivePalette,
  resolveMobilePhoneSkin,
  useMobilePhoneSkins,
} = await import("../src/lib/mobilePhoneSkins.ts");
const {
  buildMobileSocialChannelChips,
  buildMobileUnifiedInboxEntries,
  deriveMobileDynamicUpdates,
  deriveMobilePhoneSocialAccounts,
  deriveMobilePhoneSubscriptionSources,
  normalizeMobilePhoneTab,
  resolveMobilePhoneVisibleBottomTabs,
  summarizeMobilePhoneHeaderStatus,
} = await import("../src/lib/mobilePhoneSources.ts");
const {
  classifyMobileSemanticHeaderIcon,
  resolveMobileExecHeaderIcon,
} = await import("../src/lib/mobileTapPerf.ts");
const {
  buildMobileInterleavedTraceTimeline,
  resolveMobileExecLivePresentation,
} = await import("../src/lib/mobileCompanion.ts");
const { makePalette } = await import("../src/theme/tokens.ts");
const { useAssistant } = await import(`virtual-${NS}:assistant` as string);
const { MobileAssistantPhoneSheet } = await import("../src/components/MobileAssistantPhoneSheet.tsx");

function resetSkinStore() {
  useMobilePhoneSkins.setState({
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
}

describe("Mobile Phone Skins — WCAG AA Contrast & Curated Catalog", () => {
  test("ships exact 5 curated skins, 5 wallpapers, 5 hardware finishes, and 5 charms with required tactical tokens", () => {
    const expectedSkins: ReadonlyArray<[string, string, string]> = [
      ["mist-porcelain", "云瓷晴空", "AT-01"],
      ["warm-terracotta", "晴空物语", "AT-02"],
      ["midnight-bamboo", "朱砂碳纤", "AT-03"],
      ["starlight-brass", "晨曦流金", "AT-04"],
      ["glacier-frost", "极光冰晶", "AT-05"],
    ];
    assert.deepEqual(
      MOBILE_PHONE_SKINS.map((s) => [s.id, s.name, s.code]),
      expectedSkins,
    );

    const expectedFinishes: ReadonlyArray<[string, string, string]> = [
      ["titanium-porcelain", "钛瓷亮银", "FM-01"],
      ["ceramic-sky", "天青釉瓷", "FM-02"],
      ["carbon-cinnabar", "哑光碳纤", "FM-03"],
      ["brushed-brass", "拉丝流金", "FM-04"],
      ["frosted-alloy", "霜银合金", "FM-05"],
    ];
    assert.deepEqual(
      MOBILE_PHONE_FINISHES.map((f) => [f.id, f.name, f.code]),
      expectedFinishes,
    );
    assert.equal(MOBILE_PHONE_WALLPAPERS.length, 5);
    assert.equal(MOBILE_PHONE_CHARMS.length, 5);

    // Default mist-porcelain uses Mist-Titanium / Deep Petrol rather than flat generic #ffffff.
    const mist = MOBILE_PHONE_SKINS[0]!;
    assert.notEqual(mist.light.screen.toLowerCase(), "#ffffff");
    assert.equal(mist.light.ink, "#102629");
    assert.equal(mist.dark.screen, "#172D31");
    assert.equal(mist.dark.ink, "#F1F6ED");

    for (const skin of MOBILE_PHONE_SKINS) {
      for (const mode of ["light", "dark"] as const) {
        const pal = skin[mode];
        for (const token of [
          "bezel",
          "frameBorder",
          "hardShadow",
          "sheen",
          "watermark",
          "islandBg",
          "badgeRed",
          "bubbleOwnerInk",
          "accentRing",
          "wallpaperId",
          "charmId",
          "frameFinish",
        ] as const) {
          assert.ok(pal[token], `${skin.id}.${mode} missing token ${token}`);
        }
      }
    }
  });

  test("EVERY Light & Dark text/bubble pair and Game-OS Signal pair satisfies WCAG AA >= 4.5:1 and controls/badges >= 3.0:1", () => {
    const signalPairs: ReadonlyArray<[string, string, string]> = [
      ["Signal Acid-Lime + Petrol Ink", MOBILE_PHONE_SIGNALS.limeInk, MOBILE_PHONE_SIGNALS.lime],
      ["Signal Orange + Petrol Ink", MOBILE_PHONE_SIGNALS.orangeInk, MOBILE_PHONE_SIGNALS.orange],
      ["Signal Cyan + Petrol Ink", MOBILE_PHONE_SIGNALS.cyanInk, MOBILE_PHONE_SIGNALS.cyan],
    ];
    for (const [label, fg, bg] of signalPairs) {
      const ratio = computeWcagContrastRatio(fg, bg);
      assert.ok(ratio >= 4.5, `Signal WCAG AA FAIL ${label}: ${ratio.toFixed(2)}:1 (< 4.5:1)`);
    }

    for (const skin of MOBILE_PHONE_SKINS) {
      for (const mode of ["light", "dark"] as const) {
        const p = skin[mode];
        const aaPairs: ReadonlyArray<[string, string, string]> = [
          ["ink on screen", p.ink, p.screen],
          ["ink on surfaceSoft", p.ink, p.surfaceSoft],
          ["ink on bubbleExt", p.ink, p.bubbleExt],
          ["muted on screen", p.muted, p.screen],
          ["muted on surfaceSoft", p.muted, p.surfaceSoft],
          ["bubbleAsstInk on bubbleAsst", p.bubbleAsstInk, p.bubbleAsst],
          ["bubbleOwnerInk on bubbleOwner", p.bubbleOwnerInk, p.bubbleOwner],
          ["online on screen", p.online, p.screen],
          ["unread on screen", p.unread, p.screen],
          ["approval on screen", p.approval, p.screen],
          ["white on badgeRed", "#ffffff", p.badgeRed],
          ["white on islandBg", "#ffffff", p.islandBg],
        ];
        for (const [label, fg, bg] of aaPairs) {
          const ratio = computeWcagContrastRatio(fg, bg);
          assert.ok(
            ratio >= 4.5,
            `WCAG AA FAIL (${skin.id} ${mode}) ${label}: ${fg} on ${bg} = ${ratio.toFixed(2)}:1 (< 4.5:1)`,
          );
        }

        const uiControlPairs: ReadonlyArray<[string, string, string]> = [
          ["badgeRed on screen", p.badgeRed, p.screen],
          ["accentRing on screen", p.accentRing, p.screen],
        ];
        for (const [label, fg, bg] of uiControlPairs) {
          const ratio = computeWcagContrastRatio(fg, bg);
          assert.ok(
            ratio >= 3.0,
            `WCAG UI FAIL (${skin.id} ${mode}) ${label}: ${fg} on ${bg} = ${ratio.toFixed(2)}:1 (< 3.0:1)`,
          );
        }
      }
    }
  });
});

describe("Per-Assistant Scoped Try-On & Hardware Finish State Machine", () => {
  test("try-on (including finishId) is strictly scoped to one assistant and never leaks when switching assistants", () => {
    resetSkinStore();
    const store = useMobilePhoneSkins.getState();
    store.setGlobalSkin("mist-porcelain");
    store.setAssistantSkin("bot_alpha", "glacier-frost");

    store.startTryOn("main", {
      skinId: "midnight-bamboo",
      wallpaperId: "diagonal-stripe",
      finishId: "brushed-brass",
      charmId: "gold-seal",
    });

    const stateAfterStart = useMobilePhoneSkins.getState();
    const mainLook = resolveMobilePhoneAppearance("main", stateAfterStart);
    const botLook = resolveMobilePhoneAppearance("bot_alpha", stateAfterStart);

    assert.equal(mainLook.skin.id, "midnight-bamboo");
    assert.equal(mainLook.wallpaper.id, "diagonal-stripe");
    assert.equal(mainLook.finish.id, "brushed-brass");
    assert.equal(mainLook.charm.id, "gold-seal");
    assert.equal(mainLook.isTryingOn, true);

    const effLight = resolveMobilePhoneEffectivePalette(mainLook, false);
    const effDark = resolveMobilePhoneEffectivePalette(mainLook, true);
    assert.equal(effLight.shell, mainLook.finish.lightShell);
    assert.equal(effLight.bezel, mainLook.finish.lightBezel);
    assert.equal(effDark.shell, mainLook.finish.darkShell);
    assert.equal(effDark.bezel, mainLook.finish.darkBezel);

    assert.equal(botLook.skin.id, "glacier-frost");
    assert.equal(botLook.finish.id, "frosted-alloy");
    assert.equal(botLook.isTryingOn, false);
    assert.equal(resolveMobilePhoneSkin("bot_alpha", stateAfterStart).id, "glacier-frost");
  });

  test("hold-to-compare temporarily restores saved skin & finish, and cancel leaves saved state untouched", () => {
    resetSkinStore();
    const store = useMobilePhoneSkins.getState();
    store.setGlobalSkin("starlight-brass");
    store.startTryOn("main", { skinId: "midnight-bamboo", finishId: "ceramic-sky", charmId: "frost-cube" });

    assert.equal(resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState()).finish.id, "ceramic-sky");

    store.setTryOnHoldOriginal(true);
    const held = resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState());
    assert.equal(held.isTryingOn, true);
    assert.equal(held.isHoldingOriginal, true);
    assert.equal(held.skin.id, "starlight-brass");
    assert.equal(held.finish.id, "brushed-brass");
    assert.equal(held.charm.id, "gold-seal");

    store.setTryOnHoldOriginal(false);
    const resumed = resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState());
    assert.equal(resumed.skin.id, "midnight-bamboo");
    assert.equal(resumed.finish.id, "ceramic-sky");

    store.cancelTryOn();
    const afterCancel = resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState());
    assert.equal(afterCancel.isTryingOn, false);
    assert.equal(afterCancel.skin.id, "starlight-brass");
    assert.equal(afterCancel.finish.id, "brushed-brass");
    assert.equal(useMobilePhoneSkins.getState().tryOnFinishId, null);
    assert.equal(useMobilePhoneSkins.getState().perAssistantSkinId.main, undefined);
  });

  test("commitTryOn persists assistant-only custom finish/wallpaper/charm, global promotion, and reset-to-follow", () => {
    resetSkinStore();
    const store = useMobilePhoneSkins.getState();
    store.startTryOn("bot_design", {
      skinId: "warm-terracotta",
      wallpaperId: "corner-frame",
      finishId: "carbon-cinnabar",
      charmId: "star-prism",
    });
    store.commitTryOn("assistant");

    let st = useMobilePhoneSkins.getState();
    assert.equal(st.tryOnTargetAssistantId, null);
    assert.equal(st.globalSkinId, DEFAULT_MOBILE_PHONE_SKIN_ID);
    const botSaved = resolveMobilePhoneAppearance("bot_design", st);
    assert.equal(botSaved.skin.id, "warm-terracotta");
    assert.equal(botSaved.wallpaper.id, "corner-frame");
    assert.equal(botSaved.finish.id, "carbon-cinnabar");
    assert.equal(botSaved.charm.id, "star-prism");
    assert.equal(resolveMobilePhoneAppearance("main", st).skin.id, DEFAULT_MOBILE_PHONE_SKIN_ID);

    store.startTryOn("main", { skinId: "glacier-frost" });
    store.commitTryOn("global");
    st = useMobilePhoneSkins.getState();
    assert.equal(st.globalSkinId, "glacier-frost");
    assert.equal(resolveMobilePhoneSkin("main", st).id, "glacier-frost");
    assert.equal(resolveMobilePhoneSkin("bot_design", st).id, "warm-terracotta");

    store.clearAssistantSkin("bot_design");
    st = useMobilePhoneSkins.getState();
    assert.equal(resolveMobilePhoneSkin("bot_design", st).id, "glacier-frost");
    assert.equal(resolveMobilePhoneAppearance("bot_design", st).finish.id, "frosted-alloy");
    assert.equal(st.perAssistantCustom.bot_design, undefined);
    resetSkinStore();
  });
});

describe("Partner vs External Thread Isolation & Attachment Preservation", () => {
  test("preserves image/media-only external messages when text is empty and drops truly empty noise", () => {
    const items: AssistantItem[] = [
      {
        id: "img_only_1",
        ts: 1_700_000_001_000,
        role: "user",
        text: "   ",
        origin: { channel: "wechat", chatType: "dm", threadId: "wx_room_1", sender: "林岚" },
        attachments: [
          {
            id: "att_photo_1",
            kind: "image",
            name: "design-draft.png",
            mime: "image/png",
            size: 120_400,
            previewUrl: "data:image/png;base64,iVBORw0KGgo=",
          },
        ],
      },
      {
        id: "empty_noise_2",
        ts: 1_700_000_002_000,
        role: "user",
        text: "",
        origin: { channel: "wechat", chatType: "dm", threadId: "wx_empty", sender: "空消息" },
      },
      {
        id: "multi_video_3",
        ts: 1_700_000_003_000,
        role: "assistant",
        text: "",
        origin: { channel: "feishu", chatType: "group", threadId: "fs_t_9", sender: "产品同步群" },
        attachments: [
          { id: "v1", kind: "video", name: "demo1.mp4", mime: "video/mp4", size: 500_000 },
          { id: "v2", kind: "video", name: "demo2.mp4", mime: "video/mp4", size: 600_000 },
        ],
      },
    ];

    const threads = deriveMobileExternalThreads(items, "小羊");
    assert.equal(threads.length, 2);

    const feishuThread = threads.find((t) => t.channel === "feishu")!;
    assert.equal(feishuThread.snippet, "[视频 ×2]");
    assert.equal(feishuThread.messages[0]?.attachments?.length, 2);

    const wechatThread = threads.find((t) => t.channel === "wechat")!;
    assert.equal(wechatThread.title, "林岚");
    assert.equal(wechatThread.snippet, "[图片]");
    assert.equal(wechatThread.messages.length, 1);
    assert.equal(wechatThread.messages[0]?.attachments?.[0]?.id, "att_photo_1");
    assert.equal(formatAttachmentSnippet([]), "");
  });

  test("strictly isolates Partner E2EE sends from External IM threads across merged inbox", () => {
    const rooms: TeaRoomSummary[] = [
      {
        id: "dm_peer_1",
        kind: "dm",
        title: "DM",
        createdBy: "id_self",
        lastSeq: 2,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_010_000,
        members: [
          { identityId: "id_self", displayName: "小羊", signPublicKey: "pk_self", dhPublicKey: "dh_self", fingerprint: "FP-SELF-0001", role: "owner", keyEpoch: 1, joinedAt: 1_700_000_000_000, leftAt: null },
          { identityId: "id_peer", displayName: "青川", signPublicKey: "pk_peer", dhPublicKey: "dh_peer", fingerprint: "FP-PEER-0002", role: "member", keyEpoch: 1, joinedAt: 1_700_000_000_000, leftAt: null },
        ],
      },
    ];
    const msgsByRoom: Record<string, TeaDecryptedMessage[]> = {
      dm_peer_1: [
        {
          roomId: "dm_peer_1",
          roomSeq: 1,
          msgId: "m1",
          senderIdentityId: "id_peer",
          senderDeviceId: "dev_p",
          senderDisplayName: "青川",
          kind: "dm",
          keyEpoch: 1,
          text: "晚上一起核对版本吗？",
          verified: true,
          createdAt: 1_700_000_010_000,
        },
      ],
    };

    const partnerThreads = deriveMobilePartnerThreads(rooms, msgsByRoom, { dm_peer_1: 2 }, "id_self");
    const externalThreads = deriveMobileExternalThreads(
      [
        {
          id: "ext_qq_1",
          ts: 1_700_000_005_000,
          role: "user",
          text: "周末聚餐地点定了",
          origin: { channel: "qq", chatType: "dm", threadId: "qq_1", sender: "阿哲" },
        },
      ],
      "小羊",
    );

    const merged = mergeMobilePhoneThreads(partnerThreads, externalThreads);
    assert.equal(merged.length, 2);
    assert.equal(merged[0]!.source, "partner");
    assert.equal(merged[0]!.title, "青川");
    assert.equal(merged[1]!.source, "external");

    const counts = countUnreadByChannel(merged);
    assert.equal(counts.partner, 2);
    assert.equal(counts.qq, 1);
    assert.equal(counts.all, 3);
    assert.equal(filterMobilePhoneThreads(merged, "partner").length, 1);
    assert.equal(filterMobilePhoneThreads(merged, "qq").length, 1);

    assert.deepEqual(planMobilePhoneSend(merged[0], "  好的，马上看  "), {
      kind: "partner_e2ee",
      roomId: "dm_peer_1",
      text: "好的，马上看",
    });
    assert.deepEqual(planMobilePhoneSend(merged[1], "收到"), {
      kind: "external_local_draft",
      threadId: merged[1]!.id,
      text: "收到",
    });
    assert.deepEqual(planMobilePhoneSend(merged[0], "   "), { kind: "noop" });
  });

  test("Journal tab enforces privacy isolation, preserves rationale/quote fields, and formats editorial spines", () => {
    const privateMemories: AssistantMemoryNode[] = [
      {
        id: "mem_secret",
        fact: "用户偏好清淡少糖的咖啡",
        why: "多次在早晨提醒中强调不加糖浆",
        sourceQuote: "帮我点一杯少糖燕麦拿铁就好",
        tags: ["偏好"],
        temporalKind: "stable_preference",
        authority: "owner",
        validity: "current",
        confidence: 0.95,
        sourceCount: 2,
        attention: 0.9,
        tier: "hot",
        pinned: true,
        version: 1,
        recallCount: 3,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_050_000,
      },
    ];
    const items: AssistantItem[] = [
      { id: "n1", ts: 1_700_000_060_000, role: "notice", text: "每日简报：今日构建全部通过" },
      {
        id: "ext1",
        ts: 1_700_000_070_000,
        role: "notice",
        text: "外部飞书消息不应混入手账",
        origin: { channel: "feishu", chatType: "group", threadId: "t1", sender: "外部群" },
      },
    ];

    const mainJournal = deriveMobileJournalEntries({
      assistantId: "main",
      assistantName: "小羊",
      items,
      memories: privateMemories,
    });
    assert.equal(mainJournal.scopedToMain, true);
    assert.equal(mainJournal.entries.length, 2);
    assert.equal(mainJournal.entries[0]!.id, "mem:mem_secret");
    assert.equal(mainJournal.entries[0]!.why, "多次在早晨提醒中强调不加糖浆");
    assert.equal(mainJournal.entries[0]!.sourceQuote, "帮我点一杯少糖燕麦拿铁就好");
    assert.equal(mainJournal.entries[1]!.id, "brief:n1");

    const botJournal = deriveMobileJournalEntries({
      assistantId: "bot_qa",
      assistantName: "质检伙伴",
      items,
      memories: privateMemories,
      botSoulSummary: "专注回归验证",
      botMemorySummary: "最近关注移动端兼容性",
    });
    assert.equal(botJournal.scopedToMain, false);
    assert.equal(botJournal.entries.length, 2);
    assert.ok(botJournal.entries.every((e) => !e.body.includes("咖啡") && !e.body.includes("每日简报")));

    assert.equal(formatAssistantSeatCode(0), "01");
    assert.equal(formatAssistantSeatCode(11), "12");
    assert.match(formatJournalDateSpine(Date.UTC(2026, 11, 29, 12, 0, 0)), /^\d{4}\.\d{2}\.\d{2}$/);
  });
});

describe("Mobile Phone OS Pure-Data Catalog & Zero-Emoji Runtime Contracts", () => {
  const EMOJI_RE = /\p{Extended_Pictographic}/u;

  test("all skin, wallpaper, finish, and charm catalog metadata stay pure-data and emoji-free", () => {
    assert.equal(MOBILE_PHONE_SKINS.length, 5);
    assert.equal(MOBILE_PHONE_WALLPAPERS.length, 5);
    assert.equal(MOBILE_PHONE_FINISHES.length, 5);
    assert.equal(MOBILE_PHONE_CHARMS.length, 5);
    for (const skin of MOBILE_PHONE_SKINS) {
      assert.equal(EMOJI_RE.test(`${skin.code} ${skin.name} ${skin.tagline}`), false, `Emoji found in skin ${skin.id}`);
    }
    for (const wp of MOBILE_PHONE_WALLPAPERS) {
      assert.equal(EMOJI_RE.test(`${wp.code} ${wp.name} ${wp.tagline}`), false, `Emoji found in wallpaper ${wp.id}`);
    }
    for (const fm of MOBILE_PHONE_FINISHES) {
      assert.equal(EMOJI_RE.test(`${fm.code} ${fm.name} ${fm.tagline}`), false, `Emoji found in finish ${fm.id}`);
    }
    for (const ch of MOBILE_PHONE_CHARMS) {
      assert.equal(EMOJI_RE.test(`${ch.code} ${ch.name} ${ch.tagline}`), false, `Emoji found in charm ${ch.id}`);
    }
  });

  test("channel unread aggregation and send-plan isolation keep partner E2EE and external drafts strictly separate", () => {
    const partnerRoom = {
      id: "room_tea_1",
      kind: "dm" as const,
      title: "林溪",
      members: [
        { identityId: "self", displayName: "我", signingPubB64: "", boxPubB64: "", role: "owner" as const },
        { identityId: "peer_1", displayName: "林溪", signingPubB64: "", boxPubB64: "", role: "member" as const },
      ],
      federated: false,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_010_000,
      keyEpoch: 1,
    } as unknown as TeaRoomSummary;
    const partnerMsg = {
      msgId: "tm_1",
      roomId: "room_tea_1",
      senderIdentityId: "peer_1",
      senderDisplayName: "林溪",
      text: "今晚一起过新版界面",
      createdAt: 1_700_000_010_000,
      verified: true,
    } as unknown as TeaDecryptedMessage;
    const partnerThreads = deriveMobilePartnerThreads([partnerRoom], { room_tea_1: [partnerMsg] }, { room_tea_1: 2 }, "self");
    const externalThreads = deriveMobileExternalThreads(
      [
        {
          id: "ext_1",
          ts: 1_700_000_020_000,
          role: "user",
          text: "",
          origin: { channel: "feishu", threadId: "th_9", sender: "产品群" },
          attachments: [{ id: "att_1", kind: "image", name: "preview.png", mime: "image/png", size: 2048 }],
        } as AssistantItem,
      ],
      "小羊",
    );

    const merged = mergeMobilePhoneThreads(partnerThreads, externalThreads);
    assert.equal(merged.length, 2);
    const counts = countUnreadByChannel(merged);
    assert.equal(counts.partner, 2);
    assert.equal(filterMobilePhoneThreads(merged, "partner").length, 1);
    assert.equal(filterMobilePhoneThreads(merged, "feishu").length, 1);

    const partnerPlan = planMobilePhoneSend(partnerThreads[0]!, "收到，马上同步");
    assert.equal(partnerPlan.kind, "partner_e2ee");
    assert.equal(partnerPlan.roomId, "room_tea_1");

    const externalPlan = planMobilePhoneSend(externalThreads[0]!, "我已查看图片");
    assert.equal(externalPlan.kind, "external_local_draft");
  });
});

describe("Simplified Companion Phone — Message Source Center Pure-Data Invariants", () => {
  test("tab alias normalization & 2/3-tab bottom bar solver (Dress-Up never occupies bottom navigation)", () => {
    assert.equal(normalizeMobilePhoneTab("messages"), "messages");
    assert.equal(normalizeMobilePhoneTab("partners"), "partners");
    assert.equal(normalizeMobilePhoneTab("sources"), "sources");
    assert.equal(normalizeMobilePhoneTab("journal"), "sources");
    assert.equal(normalizeMobilePhoneTab("dress"), "dressup");
    assert.equal(normalizeMobilePhoneTab("dressup"), "dressup");
    assert.equal(normalizeMobilePhoneTab(undefined), "messages");

    assert.deepEqual(resolveMobilePhoneVisibleBottomTabs(false), ["messages", "sources"]);
    assert.deepEqual(resolveMobilePhoneVisibleBottomTabs(true), ["messages", "partners", "sources"]);
    assert.equal(resolveMobilePhoneVisibleBottomTabs(true).includes("dressup" as never), false);
    assert.equal(resolveMobilePhoneVisibleBottomTabs(false).includes("dressup" as never), false);
  });

  test("deriveMobilePhoneSocialAccounts & SubscriptionSources separate IM accounts from feeds with honest status & unread totals", () => {
    const connectors: AssistantConnectorConfig[] = [
      { id: "c_fs", kind: "feishu", label: "产品研发飞书", botName: "小羊飞书", enabled: true, liveState: "connected", ownerPaired: true },
      { id: "c_wx", kind: "wechat", label: "个人微信", enabled: true, liveState: "needs_pairing", ownerPaired: false },
      { id: "c_wc", kind: "wecom", label: "企业微信值班", enabled: false, liveState: "paused" },
      { id: "c_dd", kind: "dingtalk", label: "钉钉群机器人", enabled: true, liveState: "failed", liveError: "鉴权过期" },
      { id: "c_unknown", kind: "qq", label: "QQ 未连线", enabled: true },
      { id: "c_rss", kind: "rss", label: "技术周刊 RSS", enabled: true, pollIntervalMin: 30, endpoint: "https://pocket.example.com/feed.xml" },
    ];
    const extThreads = deriveMobileExternalThreads(
      [
        { id: "m1", ts: 1_700_000_010_000, role: "user", text: "飞书群里问发版时间", origin: { channel: "feishu", chatType: "group", threadId: "fs_g1", connectorId: "c_fs", sender: "发版大群" } },
        { id: "m2", ts: 1_700_000_020_000, role: "user", text: "企微审批通过了", origin: { channel: "wecom", chatType: "dm", threadId: "wc_1", connectorId: "c_wc", sender: "运维值班" } },
      ],
      "小羊",
    );

    assert.equal(extThreads.length, 2);
    assert.equal(extThreads.some((t) => t.channel === "wecom"), true);

    const accounts = deriveMobilePhoneSocialAccounts(connectors, extThreads);
    assert.equal(accounts.length, 5);
    assert.equal(accounts[0]!.id, "c_fs");
    assert.equal(accounts[0]!.liveState, "connected");
    assert.equal(accounts[0]!.liveLabel, "在线");
    assert.equal(accounts[0]!.unreadCount, 1);

    // Enabled without liveState MUST stay honest ("unknown" / "待连接"), NEVER fake online
    const qqAcct = accounts.find((a) => a.id === "c_unknown")!;
    assert.equal(qqAcct.liveState, "unknown");
    assert.equal(qqAcct.liveLabel, "待连接");

    const pausedWc = accounts.find((a) => a.id === "c_wc")!;
    assert.equal(pausedWc.liveState, "paused");
    assert.equal(pausedWc.unreadCount, 1);

    const subs = deriveMobilePhoneSubscriptionSources(connectors);
    assert.equal(subs.length, 1);
    assert.equal(subs[0]!.id, "c_rss");
    assert.equal(subs[0]!.kindLabel, "RSS 订阅");
    assert.equal(subs[0]!.liveLabel, "已启用");

    const chips = buildMobileSocialChannelChips(extThreads, accounts);
    assert.equal(chips.find((c) => c.id === "feishu")?.online, true);
    assert.equal(chips.find((c) => c.id === "feishu")?.unread, 1);

    assert.equal(
      summarizeMobilePhoneHeaderStatus({ linkStatus: "online", onlineAccountsCount: 1, totalUnread: 3 }),
      "1 个账号在线 · 3 条未读",
    );
    assert.equal(
      summarizeMobilePhoneHeaderStatus({ linkStatus: "online", onlineAccountsCount: 0, totalUnread: 0 }),
      "中继在线 · 暂无未读",
    );
  });

  test("buildMobileUnifiedInboxEntries merges partner chats, social IM chats, and dynamic updates with strict filters", () => {
    const items: AssistantItem[] = [
      { id: "fs1", ts: 1_700_000_030_000, role: "user", text: "今天下午三点过稿", origin: { channel: "feishu", chatType: "group", threadId: "fs_g", sender: "设计群" } },
      { id: "wx1", ts: 1_700_000_010_000, role: "user", text: "晚上吃饭吗", origin: { channel: "wechat", chatType: "dm", threadId: "wx_1", sender: "阿明" } },
      { id: "n1", ts: 1_700_000_020_000, role: "notice", text: "今日简报：3 项构建全部绿灯" },
    ];
    const rooms: TeaRoomSummary[] = [
      {
        id: "r_p1",
        kind: "group",
        title: "核心协作群",
        createdBy: "self",
        lastSeq: 1,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_040_000,
        members: [
          { identityId: "self", displayName: "我", signPublicKey: "k1", dhPublicKey: "d1", fingerprint: "FP1", role: "owner", keyEpoch: 1, joinedAt: 1, leftAt: null },
          { identityId: "p2", displayName: "林溪", signPublicKey: "k2", dhPublicKey: "d2", fingerprint: "FP2", role: "member", keyEpoch: 1, joinedAt: 1, leftAt: null },
        ],
      },
    ];
    const partnerThreads = deriveMobilePartnerThreads(rooms, {}, { r_p1: 1 }, "self");
    const externalThreads = deriveMobileExternalThreads(items, "小羊");
    const dyn = deriveMobileDynamicUpdates({ assistantId: "main", assistantName: "小羊", items, memories: [] });

    const allEntries = buildMobileUnifiedInboxEntries({ partnerThreads, externalThreads, dynamicUpdates: dyn.updates, filter: "all" });
    assert.equal(allEntries.length, 4);
    assert.equal(allEntries[0]!.id, "partner:r_p1");
    assert.equal(allEntries[1]!.id, "ext:feishu:fs_g");
    assert.equal(allEntries[2]!.id, "brief:n1");
    assert.equal(allEntries[3]!.id, "ext:wechat:wx_1");

    const socialOnlyFeishu = buildMobileUnifiedInboxEntries({
      partnerThreads,
      externalThreads,
      dynamicUpdates: dyn.updates,
      filter: "social",
      socialChannel: "feishu",
    });
    assert.equal(socialOnlyFeishu.length, 1);
    assert.equal(socialOnlyFeishu[0]!.id, "ext:feishu:fs_g");

    const updatesOnly = buildMobileUnifiedInboxEntries({ partnerThreads, externalThreads, dynamicUpdates: dyn.updates, filter: "updates" });
    assert.equal(updatesOnly.length, 1);
    assert.equal(updatesOnly[0]!.kind, "update");
  });
});

describe("Mobile Main Assistant ChatUI Trace Header Parity — Semantic Last-Tool Icon & <= 1 Spinner Invariant", () => {
  test("exhaustively guarantees totalSpinners <= 1 across all reachable live/settled state combinations", () => {
    for (const isTurnActive of [false, true]) {
      for (const open of [false, true]) {
        for (const hasRunningThinking of [false, true]) {
          for (const hasRunningTool of [false, true]) {
            const isLive = Boolean(isTurnActive || hasRunningThinking || hasRunningTool);
            const settledCollapsed = !isLive && !open;
            const livePres = resolveMobileExecLivePresentation({
              isLive,
              open,
              settledCollapsed,
              hasRunningThinking,
              hasRunningTool,
            });
            const entries = [
              ...(hasRunningThinking
                ? [{ id: "th", kind: "thinking" as const, title: "思考中…", status: "running" as const }]
                : []),
              ...(hasRunningTool
                ? [{ id: "tl", kind: "tool" as const, title: "运行命令", iconName: "console" as const, status: "running" as const }]
                : [{ id: "tl_done", kind: "tool" as const, title: "联网搜索", iconName: "magnify" as const, status: "done" as const }]),
            ];
            const headerIcon = resolveMobileExecHeaderIcon({
              isLive,
              open,
              entries,
              hasRunningThinking,
              hasRunningTool,
              liveShowFooter: livePres.showFooter,
              footerUsesSpinner: livePres.footerUsesSpinner,
            });

            const bodySpinners = open ? (hasRunningThinking ? 1 : 0) + (hasRunningTool ? 1 : 0) : 0;
            const footerSpinners = livePres.showFooter && livePres.footerUsesSpinner ? 1 : 0;
            const headerSpinners = headerIcon.useSpinner ? 1 : 0;
            if (!(hasRunningThinking && hasRunningTool && open)) {
              const total = bodySpinners + footerSpinners + headerSpinners;
              assert.ok(
                total <= 1,
                `Spinner invariant violated (total=${total}) for isLive=${isLive} open=${open} thinking=${hasRunningThinking} tool=${hasRunningTool}`,
              );
              if (isLive) {
                assert.equal(total, 1, `Live state must show exactly 1 spinner (got ${total}) for open=${open} thinking=${hasRunningThinking} tool=${hasRunningTool}`);
              } else {
                assert.equal(total, 0, "Settled state must render 0 spinners");
              }
            }
          }
        }
      }
    }
  });

  test("settled header icon resolves to the LAST-CALLED TOOL'S semantic icon and falls back to head-lightbulb-outline for pure thinking", () => {
    const cases: ReadonlyArray<[string, string | undefined, string]> = [
      ["搜索了「今日快讯」", "search", "magnify"],
      ["运行构建脚本", "command", "console"],
      ["修改文件 index.tsx", "edit", "file-edit-outline"],
      ["读取文件 README.md", "read", "file-document-outline"],
      ["打开网页查看详情", "browser", "web"],
      ["回复飞书群聊消息", undefined, "message-text-outline"],
      ["添加日历提醒", "schedule", "calendar-check-outline"],
      ["写入长期记忆", "memory", "book-open-variant"],
      ["委派子任务给智能体", undefined, "robot-outline"],
      ["截取画面", undefined, "camera-outline"],
      ["点击确认按钮", undefined, "cursor-default-click-outline"],
      ["列出项目目录", undefined, "folder-outline"],
    ];

    for (const [lastTitle, lastKind, expectedIcon] of cases) {
      const timeline = buildMobileInterleavedTraceTimeline({
        steps: [],
        isTurnActive: false,
        traceSteps: [
          { id: "s1", title: "读取文件 A", kind: "read", status: "done" },
          { id: "s2", title: lastTitle, kind: lastKind, status: "done" },
        ],
      });
      const icon = resolveMobileExecHeaderIcon({
        isLive: false,
        open: false,
        entries: timeline.entries,
        hasRunningThinking: false,
        hasRunningTool: false,
        liveShowFooter: false,
        footerUsesSpinner: false,
      });
      assert.equal(icon.useSpinner, false);
      assert.equal(icon.iconName, expectedIcon, `Expected ${expectedIcon} for last tool "${lastTitle}" (${lastKind}), got ${icon.iconName}`);
    }

    // Pure thinking fallback
    const thinkingTimeline = buildMobileInterleavedTraceTimeline({
      steps: [],
      thinking: "分析需求结构与约束",
      isTurnActive: false,
    });
    const pureThinkingIcon = resolveMobileExecHeaderIcon({
      isLive: false,
      open: false,
      entries: thinkingTimeline.entries,
      hasRunningThinking: false,
      hasRunningTool: false,
      liveShowFooter: false,
      footerUsesSpinner: false,
    });
    assert.equal(pureThinkingIcon.iconName, "head-lightbulb-outline");
    assert.equal(pureThinkingIcon.useSpinner, false);
    assert.equal(classifyMobileSemanticHeaderIcon("执行未知操作"), "wrench-outline");
  });
});

describe("Real Compiled <MobileAssistantPhoneSheet /> & <MobilePhoneJournalTab /> Behavioral Acceptance", () => {
  const EMOJI_RE = /\p{Extended_Pictographic}/u;
  const FORBIDDEN_COPY_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;

  test("renders slim compact identity header, 2/3-tab bottom bar, Palette Dress-Up toggle with ← 返回消息, initialTab aliases, Sources hub, and 100% internal-only ZERO external-jump controls across Light & Dark", () => {
    const RenderSheet = MobileAssistantPhoneSheet as unknown as (props: Record<string, unknown>) => unknown;
    const EXTERNAL_JUMP_COPY_RE = /管理连接|管理订阅|管理消息来源|带到主对话|去接入外部应用/u;

    for (const dark of [false, true]) {
      const palette = makePalette(dark);
      // 1. Partners disabled -> 2-tab bottom bar (`消息`, `来源`), NO `伙伴`, NO `装扮` tab, compact identity header + Palette button
      useAssistant.setState({ teaHouseEnabled: false });
      host.reset();
      host.setDark(dark);
      routerLog.length = 0;
      let dismissCount = 0;
      let legacyCallbackCalls = 0;
      const baseProps = {
        visible: true,
        palette,
        assistantName: "小羊",
        onDismiss: () => { dismissCount += 1; },
        onPromoteToMainChat: () => { legacyCallbackCalls += 1; },
        onManageConnections: () => { legacyCallbackCalls += 1; },
        onManageSubscriptions: () => { legacyCallbackCalls += 1; },
      };
      const tree = host.render(RenderSheet, baseProps);

      assert.equal(findNodes(tree, (n) => n.props.testID === "phone-live-cover").length, 0, "half-screen hero cover must be removed");
      assert.equal(findNodes(tree, (n) => n.props.testID === "phone-identity-header").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "phone-open-dressup-btn").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "phone-tab-messages").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "phone-tab-partners").length, 0, "partners tab hidden when partnersEnabled=false");
      assert.equal(findNodes(tree, (n) => n.props.testID === "phone-tab-sources").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "phone-tab-dressup").length, 0, "dressup must NEVER occupy bottom bar");
      assert.equal(findNodes(tree, (n) => n.props.testID === "phone-promote-confirm-bar").length, 0, "promote confirm bar must be removed");

      const firstScreenText = collectText(tree);
      assert.ok(firstScreenText.includes("小羊的手机"));
      assert.equal(firstScreenText.includes("小羊的手机 · 消息来源"), false, "messages tab header must not mislabel itself as 消息来源");
      assert.ok(firstScreenText.includes("发版大群"), "chats/groups must appear immediately on screen 1");
      assert.ok(firstScreenText.includes("今日简报"), "dynamic updates must appear immediately on screen 1");
      assert.equal(EMOJI_RE.test(firstScreenText), false, `dark=${dark}: zero emojis allowed`);
      assert.equal(FORBIDDEN_COPY_RE.test(firstScreenText), false, `dark=${dark}: zero forbidden retired words allowed`);
      assert.equal(EXTERNAL_JUMP_COPY_RE.test(firstScreenText), false, `dark=${dark}: zero external-jump copy allowed on inbox`);

      // Tap thread row -> thread view has ZERO `带到主对话` button -> back inside phone
      const threadRow = findNodes(tree, (n) => String(n.props.testID ?? "").startsWith("phone-thread-row-"))[0]!;
      (threadRow.props.onPress as () => void)();
      const threadTree = host.render(RenderSheet, baseProps);
      assert.equal(findNodes(threadTree, (n) => n.props.testID === "phone-thread-pane").length, 1);
      assert.equal(findNodes(threadTree, (n) => n.props.testID === "phone-promote-trigger-btn").length, 0, "thread promote button must be removed");
      assert.equal(EXTERNAL_JUMP_COPY_RE.test(collectText(threadTree)), false, `dark=${dark}: zero external-jump copy in thread view`);
      const backFromThread = findNodes(threadTree, (n) => n.props.testID === "phone-thread-back-btn")[0]!;
      (backFromThread.props.onPress as () => void)();
      const backAfterThread = host.render(RenderSheet, baseProps);

      // Tap dynamic update -> detail view has ZERO `带到主对话` button -> ← 返回消息
      const updateRow = findNodes(backAfterThread, (n) => n.props.testID === "phone-update-row-brief:n_1")[0]!;
      (updateRow.props.onPress as () => void)();
      const detailTree = host.render(RenderSheet, baseProps);
      assert.equal(findNodes(detailTree, (n) => n.props.testID === "phone-update-detail").length, 1);
      assert.equal(findNodes(detailTree, (n) => n.props.testID === "phone-update-promote-btn").length, 0, "update promote button must be removed");
      assert.equal(EXTERNAL_JUMP_COPY_RE.test(collectText(detailTree)), false, `dark=${dark}: zero external-jump copy in update detail`);
      const backFromDetail = findNodes(detailTree, (n) => n.props.testID === "phone-update-back-btn")[0]!;
      (backFromDetail.props.onPress as () => void)();
      const backToInboxTree = host.render(RenderSheet, baseProps);
      assert.equal(findNodes(backToInboxTree, (n) => n.props.testID === "phone-inbox-filter-bar").length, 1);

      // Tap top-right Palette button -> Dress-Up Studio with ← 返回消息 -> return to 消息
      const paletteBtn = findNodes(backToInboxTree, (n) => n.props.testID === "phone-open-dressup-btn")[0]!;
      (paletteBtn.props.onPress as () => void)();
      const dressTree = host.render(RenderSheet, baseProps);
      assert.equal(findNodes(dressTree, (n) => n.props.testID === "phone-dressup-studio").length, 1);
      assert.equal(findNodes(dressTree, (n) => n.props.testID === "phone-dressup-back-btn").length, 1);
      assert.ok(collectText(dressTree).includes("返回消息"));
      const dressBackBtn = findNodes(dressTree, (n) => n.props.testID === "phone-dressup-back-btn")[0]!;
      (dressBackBtn.props.onPress as () => void)();
      const returnedTree = host.render(RenderSheet, baseProps);
      assert.equal(findNodes(returnedTree, (n) => n.props.testID === "phone-tab-messages").length, 1);

      // Switch to 来源 tab -> displays External Apps + Subscription Sources with ZERO external-jump manage buttons
      const sourcesTabBtn = findNodes(returnedTree, (n) => n.props.testID === "phone-tab-sources")[0]!;
      (sourcesTabBtn.props.onPress as () => void)();
      const sourcesTree = host.render(RenderSheet, baseProps);
      assert.equal(findNodes(sourcesTree, (n) => n.props.testID === "phone-sources-tab").length, 1);
      assert.equal(findNodes(sourcesTree, (n) => n.props.testID === "phone-sources-accounts-section").length, 1);
      assert.equal(findNodes(sourcesTree, (n) => n.props.testID === "phone-sources-feeds-section").length, 1);
      assert.equal(findNodes(sourcesTree, (n) => n.props.testID === "phone-sources-manage-social-btn").length, 0, "管理连接 must be removed");
      assert.equal(findNodes(sourcesTree, (n) => n.props.testID === "phone-sources-manage-feeds-btn").length, 0, "管理订阅 must be removed");
      const sourcesText = collectText(sourcesTree);
      assert.ok(sourcesText.includes("小羊的手机 · 消息来源"), "sources tab header should display 消息来源");
      assert.ok(sourcesText.includes("小羊飞书") && sourcesText.includes("科技早报"));
      assert.equal(EMOJI_RE.test(sourcesText), false);
      assert.equal(FORBIDDEN_COPY_RE.test(sourcesText), false, `dark=${dark}: sources tab must have zero forbidden words`);
      assert.equal(EXTERNAL_JUMP_COPY_RE.test(sourcesText), false, `dark=${dark}: sources tab must have zero external-jump buttons`);

      // Tap account row inside 来源 -> switches cleanly INSIDE the phone to filtered 消息 tab (zero router push / dismiss)
      const acctRow = findNodes(sourcesTree, (n) => n.props.testID === "phone-source-account-c_fs")[0]!;
      (acctRow.props.onPress as () => void)();
      const filteredInboxTree = host.render(RenderSheet, baseProps);
      assert.equal(findNodes(filteredInboxTree, (n) => n.props.testID === "phone-inbox-filter-bar").length, 1);
      assert.equal(routerLog.length, 0, "phone interactions must NEVER push external routes");
      assert.equal(dismissCount, 0, "phone interactions must NEVER dismiss the phone");
      assert.equal(legacyCallbackCalls, 0, "deprecated external-jump callbacks must NEVER be invoked");

      // 2. Partners enabled + initialTab="journal" alias -> 3-tab bottom bar & opens 来源 seamlessly
      useAssistant.setState({ teaHouseEnabled: true });
      host.reset();
      host.setDark(dark);
      const journalAliasTree = host.render(RenderSheet, { ...baseProps, initialTab: "journal" });
      assert.equal(findNodes(journalAliasTree, (n) => n.props.testID === "phone-sources-tab").length, 1, "initialTab='journal' must open 来源");
      assert.equal(findNodes(journalAliasTree, (n) => n.props.testID === "phone-tab-messages").length, 1);
      assert.equal(findNodes(journalAliasTree, (n) => n.props.testID === "phone-tab-partners").length, 1);
      assert.equal(findNodes(journalAliasTree, (n) => n.props.testID === "phone-tab-sources").length, 1);

      // 3. initialTab="dress" alias -> opens Dress-Up Studio directly
      host.reset();
      host.setDark(dark);
      const dressAliasTree = host.render(RenderSheet, { ...baseProps, initialTab: "dress" });
      assert.equal(findNodes(dressAliasTree, (n) => n.props.testID === "phone-dressup-studio").length, 1, "initialTab='dress' must open Dress-Up directly");
      assert.equal(findNodes(dressAliasTree, (n) => n.props.testID === "phone-dressup-back-btn").length, 1);
    }
  });
});
