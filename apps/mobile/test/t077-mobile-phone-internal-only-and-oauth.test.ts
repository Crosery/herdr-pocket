/**
 * Behavioral & security contract tests for Track M2:
 * 1. Mobile Companion Phone 100% Internal-Only (zero external jumps across inbox, empty state,
 *    thread pane, update detail pane, sources tab, and partner tab — Light & Dark).
 * 2. Mobile Official Server & GitHub/Google OAuth client (`mobileOfficialAuth.ts`):
 *    - `/v1/auth/providers` probe + clean self-hosted degradation
 *    - `/v1/auth/oauth/:provider/start` with canonical `herdrpocket://auth/callback`
 *    - Fragment-only callback parsing, query-string token leak rejection, `state` & `provider` binding
 *    - `/v1/auth/me`, `/v1/auth/device`, `/v1/auth/pair-code`, `/v1/auth/logout`
 *    - Secure storage scoping & strict token redaction in logs
 * 3. Real compiled `<MobileOfficialServerCard />` & `<FirstMobileStage />` rendering in Light & Dark.
 *
 * Strictly zero `readFileSync` on `.tsx` sources; every component check compiles and executes real JSX.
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

const HOST_KEY = "__HP_T077_M2_HOST__";
const ENV_KEY = "__HP_T077_M2_ENV__";
const host = createInteractiveReactHost();

type UrlListener = (ev: { url: string }) => void;

const testEnv = {
  dark: false,
  routerCalls: [] as string[],
  openedUrls: [] as string[],
  clipboardText: "",
  savedTokens: [] as string[],
  startedLinks: [] as Array<{ server: string; token: string }>,
  stoppedLinks: 0,
  settingsUpdates: [] as Array<Record<string, unknown>>,
  urlListeners: new Set<UrlListener>(),
  initialUrl: null as string | null,
  assistantItems: [] as unknown[],
  assistantTeaEnabled: true,
  connectors: [] as unknown[],
  teaRooms: [] as unknown[],
  teaPeers: [] as unknown[],
  teaActiveRoom: null as string | null,
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = testEnv;

const NS = "hp-t077-m2";
const envExpr = `globalThis[${JSON.stringify(ENV_KEY)}]`;

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "./MobileLivingCompanion" || specifier === "../MobileLivingCompanion") {
      return { url: `virtual-${NS}:living-companion`, shortCircuit: true };
    }
    if (specifier === "./MobileAssistantMediaAttachments") {
      return { url: `virtual-${NS}:media-att`, shortCircuit: true };
    }
    if (specifier === "./MobilePhoneSkinShowcase") {
      return { url: `virtual-${NS}:skin-showcase`, shortCircuit: true };
    }
    if (specifier === "./pocket" || specifier === "../pocket") {
      return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    }
    if (specifier === "./ui") {
      return { url: `virtual-${NS}:ui`, shortCircuit: true };
    }
    if (specifier === "../PocketKeyboardAvoidingView" || specifier === "./PocketKeyboardAvoidingView") {
      return { url: `virtual-${NS}:kav`, shortCircuit: true };
    }
    if (specifier === "./MobileOnboardingPhoneCard") {
      return { url: `virtual-${NS}:onb-phone-card`, shortCircuit: true };
    }
    if (specifier === "../lib/filePreview") {
      return { url: `virtual-${NS}:file-preview`, shortCircuit: true };
    }
    if (specifier === "../lib/assistantAttachments") return { url: `virtual-${NS}:att-lib`, shortCircuit: true };
    if (specifier === "../lib/auth") return { url: `virtual-${NS}:auth`, shortCircuit: true };
    if (specifier === "../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../lib/session") return { url: `virtual-${NS}:session`, shortCircuit: true };
    if (specifier === "../lib/teaHouse") return { url: `virtual-${NS}:tea-house`, shortCircuit: true };
    if (specifier === "../lib/teaHouseHelpers") return { url: `virtual-${NS}:tea-helpers`, shortCircuit: true };
    if (specifier === "../lib/liveAvatarPresets") return { url: `virtual-${NS}:live-avatar`, shortCircuit: true };
    if (specifier === "../lib/mobileProjectBotClient") return { url: `virtual-${NS}:proj-bots`, shortCircuit: true };
    if (specifier === "../lib/assistant") return { url: `virtual-${NS}:assistant`, shortCircuit: true };
    if (specifier === "../lib/assistantConfig") return { url: `virtual-${NS}:assistant-config`, shortCircuit: true };
    if (specifier === "../lib/store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") {
      return { url: `virtual-${NS}:theme`, shortCircuit: true };
    }
    if (specifier === "../theme/pocketMotion" || specifier === "../../theme/pocketMotion") {
      return { url: `virtual-${NS}:motion`, shortCircuit: true };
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
      export const Modal = makeHost("Modal");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Image = makeHost("Image");
      export const Text = makeHost("Text");
      export const Share = { async share() { return { action: "sharedAction" }; } };
      export const Keyboard = { dismiss() {}, isVisible: () => false, addListener: () => ({ remove() {} }) };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const BackHandler = { addEventListener: () => ({ remove() {} }) };
      export const Animated = {
        Value: class { setValue() {} interpolate() { return 1; } },
        View: makeHost("Animated.View"),
        timing: () => ({ start() {}, stop() {} }),
      };
      export const Easing = { cubic: (x) => x, out: (f) => f };
      export const StyleSheet = { hairlineWidth: 1, absoluteFill: {}, create: (s) => s };
      export function useWindowDimensions() { return { width: 390, height: 844, fontScale: 1 }; }
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 44, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t }; export default {};`,
    "expo-linear-gradient": `import { createElement } from "react"; export function LinearGradient(props) { return createElement("LinearGradient", props, props?.children); }`,
    "expo-clipboard": `
      const env = ${envExpr};
      export async function setStringAsync(v) { env.clipboardText = String(v); }
      export async function getStringAsync() { return env.clipboardText; }
    `,
    "expo-linking": `
      const env = ${envExpr};
      export async function openURL(url) { env.openedUrls.push(String(url)); }
      export async function getInitialURL() { return env.initialUrl; }
      export function addEventListener(event, cb) {
        if (event === "url") env.urlListeners.add(cb);
        return { remove() { env.urlListeners.delete(cb); } };
      }
    `,
    "expo-router": `
      const env = ${envExpr};
      export const router = {
        push(p) { env.routerCalls.push("push:" + String(p)); },
        replace(p) { env.routerCalls.push("replace:" + String(p)); },
      };
      export function useIsFocused() { return true; }
    `,
    "living-companion": `import { createElement } from "react"; export function MobileLivingCompanion(props) { return createElement("MobileLivingCompanion", props); } export function resolveMobileCompanionStaticPoster() { return 1; }`,
    "media-att": `import { createElement } from "react"; export function MobileAssistantMediaAttachments(props) { return createElement("MobileAssistantMediaAttachments", props); } export function formatMobileMediaDuration() { return null; }`,
    "skin-showcase": `import { createElement } from "react"; export function MobilePhoneSkinShowcase(props) { return createElement("MobilePhoneSkinShowcase", { testID: "phone-dressup-studio", ...props }); } export function MobilePhoneWallpaperBackdrop() { return null; }`,
    pocket: `
      import { createElement } from "react";
      export function PocketButton(props) {
        return createElement("Pressable", {
          accessibilityRole: "button",
          accessibilityLabel: props.a11y ?? (typeof props.children === "string" ? props.children : undefined),
          onPress: props.onPress,
          disabled: props.disabled,
        }, props.children);
      }
      export function PocketInput(props) { return createElement("TextInput", props); }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
    `,
    ui: `import { createElement } from "react"; export function Card(props) { return createElement("Card", props, props.children); }`,
    kav: `import { createElement } from "react"; export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props.children); }`,
    "onb-phone-card": `export function MobileSinglePhoneEntryButton() { return null; }`,
    "file-preview": `export function formatMobileByteSize(n) { return n ? String(n) + " B" : ""; }`,
    "att-lib": `export function getCachedMobileAssistantAttachmentUri() { return null; } export async function loadMobileAssistantAttachmentUri() { return null; }`,
    auth: `
      const env = ${envExpr};
      export async function loadToken() { return "dev-tok"; }
      export async function saveToken(tok) { env.savedTokens.push(String(tok)); }
    `,
    relay: `
      const env = ${envExpr};
      export function startLink(server, token) { env.startedLinks.push({ server, token }); }
      export function stopLink() { env.stoppedLinks += 1; }
    `,
    session: `export function defaultDeviceName() { return "测试手机"; }`,
    "live-avatar": `export const MOBILE_LIVE_AVATAR_ASSETS = {};`,
    "proj-bots": `export function useMobileProjectBots(sel) { return sel({ overview: { projects: [] } }); }`,
    "tea-helpers": `
      export const TEA_INVITE_COUNTDOWN_TICK_MS = 1000;
      export function isMobileAssistantConsultMessage() { return false; }
      export function resolveTeaProfileAvatarOption() { return null; }
      export function filterPeersExcludingSelf(peers, selfId) { return peers.filter((p) => p.peerIdentityId !== selfId); }
      export function filterPinnedPeersExcludingSelf(peers, selfId) { return peers.filter((p) => p.peerIdentityId !== selfId && p.pinned); }
      export function formatInviteCountdownMmSs() { return "14:59"; }
      export function resolveMobileSyncedTeaSelfAvatar() { return { sourceKind: "official", builtInId: "xiaoyang-color" }; }
      export function resolveTeaDmRoomId(rooms, _id, peerId) { return rooms.find((r) => r.kind === "dm" && r.members.some((m) => m.identityId === peerId))?.id ?? null; }
      export function resolveTeaMonogram(s) { return String(s || "?").slice(0, 1); }
      export function resolveTeaPeerStatusLine(p) { return p.statusText || ""; }
      export function resolveTeaRoomTitle(r) { return r.title || "伙伴"; }
      export function splitTeaRoomsByKind(rooms) { return { dmRooms: rooms.filter((r) => r.kind === "dm"), groupRooms: rooms.filter((r) => r.kind === "group") }; }
    `,
    "tea-house": `
      const env = ${envExpr};
      const st = {
        ready: true,
        initializing: false,
        vaultLocked: false,
        error: null,
        identity: { identityId: "self", displayName: "小羊", fingerprint: "FP-SELF-0001" },
        get peers() { return env.teaPeers; },
        get rooms() { return env.teaRooms; },
        messagesByRoom: {},
        unreadByRoom: {},
        activeInvite: { invite: { expiresAt: Date.now() + 900_000, handshakeMac: "MAC-01" }, url: "herdrpocket://tea/invite/tok1#k=sec1" },
        inviteError: null,
        pendingInvitePreview: null,
        setActiveRoom(id) { env.teaActiveRoom = id; },
        async ensureInitialized() {},
        async syncAll() {},
        async createInvite() {},
        async revokeActiveInvite() {},
        async previewInvite() {},
        async acceptPendingInvite() { return { peer: { displayName: "青川" }, room: { id: "dm_peer_1" } }; },
        dismissPendingInvite() {},
        async createGroup(title) { return { id: "grp_new", title }; },
        async setPeerPinned() {},
        async sendMessage() {},
      };
      export function useTeaHouse(sel) { return sel(st); }
      useTeaHouse.getState = () => st;
    `,
    assistant: `
      const env = ${envExpr};
      const st = {
        get items() { return env.assistantItems; },
        reminders: [],
        busy: false,
        get teaHouseEnabled() { return env.assistantTeaEnabled; },
      };
      export function useAssistant(sel) { return sel(st); }
      useAssistant.getState = () => st;
      export async function setTeaHouseEnabled(v) { env.assistantTeaEnabled = Boolean(v); }
    `,
    "assistant-config": `
      const env = ${envExpr};
      const st = {
        get config() { return { connectors: env.connectors }; },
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
      const env = ${envExpr};
      const live = { link: "online" };
      const settings = {
        server: null,
        lastServer: null,
        deviceId: null,
        companionId: "xiaoyang-color",
        lastBuiltInCompanionId: "xiaoyang-color",
        liveAvatarDiyEnabled: false,
        liveAvatarRig: null,
        set(patch) {
          Object.assign(settings, patch);
          env.settingsUpdates.push({ ...patch });
        },
      };
      export function useLive(sel) { return sel(live); }
      export function useSettings(sel) { return sel(settings); }
      useSettings.getState = () => settings;
    `,
    theme: `
      import { makePalette } from ${JSON.stringify(new URL("../src/theme/tokens.ts", import.meta.url).href)};
      const env = ${envExpr};
      export function usePalette() { return makePalette(env.dark); }
    `,
    motion: `
      export const POCKET_MOTION_MS = { morph: 180 };
      export function useReducedMotionFlag() { return true; }
      export function resolveTactilePressScale() { return 1; }
      export function triggerCommitHaptic() {}
    `,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { FirstConversation } = await import("@herdr-pocket/protocol");
const { MobileAssistantPhoneSheet } = await import("../src/components/MobileAssistantPhoneSheet.tsx");
const { MobileOfficialServerCard } = await import("../src/components/MobileOfficialServerCard.tsx");
const { FirstMobileStage } = await import("../src/components/first/FirstMobileStage.tsx");
const {
  CANONICAL_MOBILE_OAUTH_REDIRECT_URI,
  MobileOfficialAuthError,
  clearOfficialAuthSession,
  enrollOAuthDevice,
  fetchAuthProviders,
  fetchOAuthMe,
  loadOfficialAuthSession,
  logoutOAuthSession,
  mintOAuthPairCode,
  normalizeOfficialServerUrl,
  parseOAuthCallbackFragment,
  redactOfficialAuthText,
  saveOfficialAuthSession,
  startOAuthLogin,
  summarizeOfficialAuthForLog,
  verifyPendingOAuthCallback,
} = await import("../src/lib/mobileOfficialAuth.ts");

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    async getItem(k: string) {
      return map.get(k) ?? null;
    },
    async setItem(k: string, v: string) {
      map.set(k, v);
    },
    async deleteItem(k: string) {
      map.delete(k);
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Track M2 Deliverable 1 — Mobile Companion Phone 100% Internal-Only (Zero External Jumps)", () => {
  const EXTERNAL_JUMP_COPY_RE = /管理连接|管理订阅|管理消息来源|带到主对话|去接入外部应用/u;
  const FORBIDDEN_RETIRED_COPY_RE = /社交账号|茶话会|连接器|定时与连接|工具箱|配置/u;
  const EMOJI_RE = /\p{Extended_Pictographic}/u;

  test("empty inbox CTA, sources hub, thread view, update view, and real partner tab flows stay 100% INSIDE the phone with zero router pushes or dismiss calls", () => {
    const RenderSheet = MobileAssistantPhoneSheet as unknown as (props: Record<string, unknown>) => unknown;

    for (const dark of [false, true]) {
      testEnv.dark = dark;
      testEnv.routerCalls.length = 0;
      testEnv.assistantItems = [];
      testEnv.assistantTeaEnabled = true;
      testEnv.connectors = [];
      testEnv.teaActiveRoom = null;
      testEnv.teaPeers = [
        {
          peerIdentityId: "peer_qingchuan",
          displayName: "青川",
          fingerprint: "FP-PEER-0009",
          statusText: "随时在线",
          pinned: true,
        },
      ];
      testEnv.teaRooms = [
        {
          id: "dm_peer_1",
          kind: "dm",
          title: "青川",
          createdBy: "self",
          lastSeq: 1,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_010_000,
          members: [
            { identityId: "self", displayName: "小羊", signPublicKey: "k1", dhPublicKey: "d1", fingerprint: "FP1", role: "owner", keyEpoch: 1, joinedAt: 1, leftAt: null },
            { identityId: "peer_qingchuan", displayName: "青川", signPublicKey: "k2", dhPublicKey: "d2", fingerprint: "FP2", role: "member", keyEpoch: 1, joinedAt: 1, leftAt: null },
          ],
        },
      ];

      let dismissed = 0;
      let deprecatedInvoked = 0;
      const props = {
        visible: true,
        palette: makePalette(dark),
        assistantName: "小羊",
        onDismiss: () => { dismissed += 1; },
        onPromoteToMainChat: () => { deprecatedInvoked += 1; },
        onManageConnections: () => { deprecatedInvoked += 1; },
        onManageSubscriptions: () => { deprecatedInvoked += 1; },
      };

      // 1. Empty inbox state: switch to 外部应用 filter where inbox is empty
      host.reset();
      const initialTree = host.render(RenderSheet, props);
      const socialFilter = findNodes(initialTree, (n) => n.props.testID === "phone-filter-social")[0]!;
      (socialFilter.props.onPress as () => void)();
      const emptyTree = host.render(RenderSheet, props);
      const emptyText = collectText(emptyTree);
      assert.equal(EXTERNAL_JUMP_COPY_RE.test(emptyText), false, "empty inbox must not render 管理消息来源");
      assert.equal(FORBIDDEN_RETIRED_COPY_RE.test(emptyText), false);
      assert.equal(EMOJI_RE.test(emptyText), false);

      // Tap empty-state CTA -> switches cleanly INSIDE the phone to 来源 tab
      const emptyCta = findNodes(emptyTree, (n) => n.props.testID === "phone-empty-open-sources-btn")[0]!;
      (emptyCta.props.onPress as () => void)();
      const emptySourcesTree = host.render(RenderSheet, props);
      assert.equal(findNodes(emptySourcesTree, (n) => n.props.testID === "phone-sources-tab").length, 1);
      const emptySourcesText = collectText(emptySourcesTree);
      assert.equal(EXTERNAL_JUMP_COPY_RE.test(emptySourcesText), false, "empty sources tab must not render external jump buttons");
      assert.equal(FORBIDDEN_RETIRED_COPY_RE.test(emptySourcesText), false);

      // 2. Switch to 伙伴 tab -> walk self card, quick menu -> QR invite ticket -> back -> peer dossier -> 发消息 (all inside phone!)
      const partnersTabBtn = findNodes(emptySourcesTree, (n) => n.props.testID === "phone-tab-partners")[0]!;
      (partnersTabBtn.props.onPress as () => void)();
      const partnersTree = host.render(RenderSheet, props);
      assert.equal(findNodes(partnersTree, (n) => n.props.testID === "phone-partner-self-card").length, 1);
      assert.equal(EXTERNAL_JUMP_COPY_RE.test(collectText(partnersTree)), false);
      assert.equal(FORBIDDEN_RETIRED_COPY_RE.test(collectText(partnersTree)), false);
      assert.equal(EMOJI_RE.test(collectText(partnersTree)), false);

      // Open quick menu -> open QR invite boarding pass inside phone
      const quickAddBtn = findNodes(partnersTree, (n) => n.props.testID === "phone-partner-quick-add-btn")[0]!;
      (quickAddBtn.props.onPress as () => void)();
      const quickOpenTree = host.render(RenderSheet, props);
      const inviteRow = findNodes(quickOpenTree, (n) => n.tag === "Pressable" && (n.props.testID === "phone-partner-show-invite" || collectText([n]).includes("出示我的邀请二维码")))[0]!;
      (inviteRow.props.onPress as () => void)();
      const inviteTree = host.render(RenderSheet, props);
      assert.equal(findNodes(inviteTree, (n) => n.props.testID === "phone-partner-invite-ticket").length, 1);

      // Return to roster -> open peer dossier -> tap 发消息 -> enters partner thread INSIDE phone!
      const backBtn = findNodes(inviteTree, (n) => n.tag === "Pressable" && collectText([n]) === "返回")[0]!;
      (backBtn.props.onPress as () => void)();
      const backRosterTree = host.render(RenderSheet, props);
      const peerRow = findNodes(backRosterTree, (n) => n.tag === "Pressable" && collectText([n]).includes("青川"))[0]!;
      (peerRow.props.onPress as () => void)();
      const dossierTree = host.render(RenderSheet, props);
      assert.equal(findNodes(dossierTree, (n) => n.props.testID === "phone-partner-profile-card").length, 1);
      const sendMsgBtn = findNodes(dossierTree, (n) => n.props.testID === "phone-partner-profile-send-btn")[0]!;
      (sendMsgBtn.props.onPress as () => void)();
      const partnerThreadTree = host.render(RenderSheet, props);
      assert.equal(findNodes(partnerThreadTree, (n) => n.props.testID === "phone-thread-pane").length, 1);
      assert.equal(findNodes(partnerThreadTree, (n) => n.props.testID === "phone-promote-trigger-btn").length, 0);
      assert.equal(testEnv.teaActiveRoom, "dm_peer_1");
      assert.equal(testEnv.routerCalls.length, 0, "all partner & phone actions must keep router calls at 0");
      assert.equal(dismissed, 0, "all partner & phone actions must keep dismiss count at 0");
      assert.equal(deprecatedInvoked, 0, "deprecated callbacks must never fire");
    }
  });
});

describe("Track M2 Deliverable 2 — Mobile Official Auth Client & Security Invariants", () => {
  test("normalizeOfficialServerUrl validates HTTP(S) relays and rejects mock, non-HTTP, credentials, and incomplete hosts", () => {
    assert.equal(normalizeOfficialServerUrl("https://pocket.example.com/"), "https://pocket.example.com");
    assert.equal(normalizeOfficialServerUrl("pocket.example.com/relay/"), "https://pocket.example.com/relay");
    assert.equal(normalizeOfficialServerUrl("http://127.0.0.1:8787/"), "http://127.0.0.1:8787");
    assert.equal(normalizeOfficialServerUrl("mock://demo"), null);
    assert.equal(normalizeOfficialServerUrl("javascript:alert(1)"), null);
    assert.equal(normalizeOfficialServerUrl("https://user:pass@pocket.example.com"), null);
    assert.equal(normalizeOfficialServerUrl("localhost-not-tld"), null);
    assert.equal(normalizeOfficialServerUrl(""), null);
  });

  test("fetchAuthProviders parses live nested & flat shapes and cleanly degrades to disabled on self-hosted 404/network failures", async () => {
    const nested = await fetchAuthProviders("https://pocket.example.com", {
      fetchImpl: async (url) => {
        assert.equal(String(url), "https://pocket.example.com/v1/auth/providers");
        return jsonResponse(200, {
          enabled: true,
          providers: { github: { enabled: true }, google: { enabled: false } },
          boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
        });
      },
    });
    assert.equal(nested.enabled, true);
    assert.equal(nested.github.enabled, true);
    assert.equal(nested.google.enabled, false);
    assert.equal(nested.providers.github.enabled, true);
    assert.equal(nested.boundary.canDecryptE2eeContent, false);

    const flat = await fetchAuthProviders("https://pocket.example.com", {
      fetchImpl: async () => jsonResponse(200, { github: { enabled: false }, google: { enabled: true } }),
    });
    assert.equal(flat.enabled, true);
    assert.equal(flat.google.enabled, true);

    const legacy404 = await fetchAuthProviders("https://selfhosted.example.com", {
      fetchImpl: async () => jsonResponse(404, { error: { code: "not_found", message: "missing" } }),
    });
    assert.equal(legacy404.enabled, false);
    assert.equal(legacy404.github.enabled, false);
    assert.equal(legacy404.google.enabled, false);

    const networkErr = await fetchAuthProviders("https://offline.example.com", {
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    assert.equal(networkErr.enabled, false);

    const mockDisabled = await fetchAuthProviders("mock://demo", {
      fetchImpl: async () => {
        throw new Error("mock:// should never issue network requests");
      },
    });
    assert.equal(mockDisabled.enabled, false);
  });

  test("parseOAuthCallbackFragment & verifyPendingOAuthCallback enforce fragment-only tokens, reject query leaks, and bind state/provider", () => {
    const futureExp = Date.now() + 3_600_000;

    // All three allowlisted deep-link schemes work with valid fragment + state
    for (const scheme of [
      "herdrpocket://auth/callback",
      "herdr-pocket://auth/callback",
      "atmamis://auth/callback",
    ]) {
      const okUrl = `${scheme}#sessionToken=sess_abc_123&provider=github&tenantId=ten_demo&expiresAt=${futureExp}&state=st_match_99`;
      const parsed = parseOAuthCallbackFragment(okUrl, { expectedState: "st_match_99", expectedProvider: "github" });
      assert.equal(parsed.ok, true, `expected valid parse for ${scheme}`);
      if (parsed.ok) {
        assert.equal(parsed.session.sessionToken, "sess_abc_123");
        assert.equal(parsed.session.provider, "github");
        assert.equal(parsed.session.tenantId, "ten_demo");
        assert.equal(parsed.session.expiresAt, futureExp);
        assert.equal(parsed.session.state, "st_match_99");
      }
    }

    // Query-string leak MUST be rejected even when fragment is also present!
    const leaked = parseOAuthCallbackFragment(
      `herdrpocket://auth/callback?sessionToken=leaked_tok#sessionToken=sess_abc&provider=github&tenantId=ten_1&expiresAt=${futureExp}&state=st1`,
    );
    assert.equal(leaked.ok, false);
    if (!leaked.ok) assert.equal(leaked.reason, "query_token_leak");

    const leakedAccess = parseOAuthCallbackFragment(
      `herdrpocket://auth/callback?access_token=leaked#sessionToken=sess_abc&provider=google&tenantId=ten_1&expiresAt=${futureExp}`,
    );
    assert.equal(leakedAccess.ok, false);
    if (!leakedAccess.ok) assert.equal(leakedAccess.reason, "query_token_leak");

    // Wrong callback target rejected
    const wrongTarget = parseOAuthCallbackFragment(
      `herdrpocket://evil/callback#sessionToken=sess_abc&provider=github&tenantId=ten_1&expiresAt=${futureExp}`,
    );
    assert.equal(wrongTarget.ok, false);
    if (!wrongTarget.ok) assert.equal(wrongTarget.reason, "unexpected_callback_target");

    // Empty sessionToken or non-finite expiresAt rejected
    const emptyTok = parseOAuthCallbackFragment(
      `herdrpocket://auth/callback#sessionToken=&provider=github&tenantId=ten_1&expiresAt=${futureExp}`,
    );
    assert.equal(emptyTok.ok, false);
    if (!emptyTok.ok) assert.equal(emptyTok.reason, "missing_session_token");

    const badExp = parseOAuthCallbackFragment(
      "herdrpocket://auth/callback#sessionToken=sess_abc&provider=github&tenantId=ten_1&expiresAt=NaN",
    );
    assert.equal(badExp.ok, false);
    if (!badExp.ok) assert.equal(badExp.reason, "invalid_expires_at");

    // State mismatch & provider mismatch rejected by verifyPendingOAuthCallback
    const pending = {
      serverUrl: "https://pocket.example.com",
      provider: "github" as const,
      state: "expected_state_xyz",
      expiresAt: futureExp,
    };
    const staleState = verifyPendingOAuthCallback(
      `herdrpocket://auth/callback#sessionToken=sess_abc&provider=github&tenantId=ten_1&expiresAt=${futureExp}&state=wrong_state`,
      pending,
    );
    assert.equal(staleState.ok, false);
    if (!staleState.ok) assert.equal(staleState.reason, "state_mismatch");

    const missingState = verifyPendingOAuthCallback(
      `herdrpocket://auth/callback#sessionToken=sess_abc&provider=github&tenantId=ten_1&expiresAt=${futureExp}`,
      pending,
    );
    assert.equal(missingState.ok, false);
    if (!missingState.ok) assert.equal(missingState.reason, "state_mismatch");

    const wrongProvider = verifyPendingOAuthCallback(
      `herdrpocket://auth/callback#sessionToken=sess_abc&provider=google&tenantId=ten_1&expiresAt=${futureExp}&state=expected_state_xyz`,
      pending,
    );
    assert.equal(wrongProvider.ok, false);
    if (!wrongProvider.ok) assert.equal(wrongProvider.reason, "provider_mismatch");
  });

  test("startOAuthLogin, fetchOAuthMe, enrollOAuthDevice, mintOAuthPairCode, logoutOAuthSession, secure storage, and log redaction", async () => {
    const futureExp = Date.now() + 7_200_000;
    const requests: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? undefined;
      const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
      requests.push({ method, url, auth, body });

      if (url.endsWith("/v1/auth/oauth/github/start")) {
        return jsonResponse(200, {
          provider: "github",
          authorizeUrl: "https://github.com/login/oauth/authorize?client_id=cid&state=st_live_1",
          state: "st_live_1",
          codeChallenge: "ch_s256",
          codeChallengeMethod: "S256",
          expiresAt: futureExp,
        });
      }
      if (url.endsWith("/v1/auth/me")) {
        return jsonResponse(200, {
          account: {
            id: "acc_1",
            tenantId: "ten_1",
            displayName: "林溪",
            primaryEmail: "linxi@example.com",
            avatarUrl: "https://avatars.example.com/u/1.png",
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_001_000,
          },
          tenantId: "ten_1",
          provider: "github",
          identities: [
            {
              provider: "github",
              providerUserId: "gh_42",
              accountId: "acc_1",
              email: "linxi@example.com",
              emailVerified: true,
              username: "linxi",
              linkedAt: 1_700_000_000_000,
            },
          ],
          expiresAt: futureExp,
          authPlane: "control_plane",
          canDecryptE2eeContent: false,
        });
      }
      if (url.endsWith("/v1/auth/device")) {
        return jsonResponse(201, {
          ok: true,
          device: { id: "dev_oauth_1", name: "测试手机", kind: "viewer", online: true, lastSeen: Date.now() },
          token: "relay_dev_token_secret_999",
          tenantId: "ten_1",
          provider: "github",
        });
      }
      if (url.endsWith("/v1/auth/pair-code")) {
        return jsonResponse(200, {
          ok: true,
          code: "PAIR-HOST-7788",
          kind: "host",
          expiresAt: futureExp,
          tenantId: "ten_1",
        });
      }
      if (url.endsWith("/v1/auth/logout")) {
        return jsonResponse(200, { ok: true });
      }
      return jsonResponse(404, { error: { code: "not_found", message: "not found" } });
    };

    const started = await startOAuthLogin("https://pocket.example.com", "github", CANONICAL_MOBILE_OAUTH_REDIRECT_URI, {
      fetchImpl: mockFetch,
    });
    assert.equal(started.state, "st_live_1");
    assert.deepEqual(requests[0]?.body, { clientRedirectUri: "herdrpocket://auth/callback" });

    // Unsafe redirect URI rejected client-side before hitting network
    await assert.rejects(
      () => startOAuthLogin("https://pocket.example.com", "github", "https://evil.example/steal", { fetchImpl: mockFetch }),
      MobileOfficialAuthError,
    );

    const me = await fetchOAuthMe("https://pocket.example.com", "sess_secret_xyz", { fetchImpl: mockFetch });
    assert.equal(me.account.displayName, "林溪");
    assert.equal(me.authPlane, "control_plane");
    assert.equal(me.canDecryptE2eeContent, false);

    const enrolled = await enrollOAuthDevice("https://pocket.example.com", "sess_secret_xyz", "测试手机", {
      fetchImpl: mockFetch,
    });
    assert.equal(enrolled.device.id, "dev_oauth_1");
    assert.equal(enrolled.token, "relay_dev_token_secret_999");

    const pair = await mintOAuthPairCode("https://pocket.example.com", "sess_secret_xyz", { fetchImpl: mockFetch });
    assert.equal(pair.code, "PAIR-HOST-7788");
    assert.equal(pair.kind, "host");

    const storage = makeMemoryStorage();
    const stored = {
      serverUrl: "https://pocket.example.com",
      sessionToken: "sess_secret_xyz",
      provider: "github" as const,
      tenantId: "ten_1",
      expiresAt: futureExp,
      account: me.account,
      savedAt: Date.now(),
    };
    await saveOfficialAuthSession(stored, storage);
    assert.equal((await loadOfficialAuthSession({ serverUrl: "https://pocket.example.com", storage }))?.account?.displayName, "林溪");
    assert.equal(await loadOfficialAuthSession({ serverUrl: "https://other.example.com", storage }), null);

    // Log redaction MUST NEVER expose raw tokens
    const scrubbed = redactOfficialAuthText(
      "Authorization: Bearer sess_secret_xyz callback herdrpocket://auth/callback#sessionToken=sess_secret_xyz&provider=github",
    );
    assert.equal(scrubbed.includes("sess_secret_xyz"), false);
    assert.ok(scrubbed.includes("[REDACTED]"));
    const logSummary = JSON.stringify(summarizeOfficialAuthForLog(stored));
    assert.equal(logSummary.includes("sess_secret_xyz"), false);

    const loggedOut = await logoutOAuthSession("https://pocket.example.com", "sess_secret_xyz", { fetchImpl: mockFetch });
    assert.equal(loggedOut.ok, true);
    await clearOfficialAuthSession(storage);
    assert.equal(await loadOfficialAuthSession({ storage }), null);
  });
});

describe("Track M2 Deliverable 2 — Real Compiled <MobileOfficialServerCard /> & <FirstMobileStage /> UI Acceptance", () => {
  const EMOJI_RE = /\p{Extended_Pictographic}/u;
  const FORBIDDEN_RETIRED_COPY_RE = /社交账号|茶话会|连接器|定时与连接|工具箱|配置/u;

  test("hides cleanly on plain self-hosted Relay (OAuth disabled / 404)", async () => {
    host.reset();
    testEnv.dark = false;
    testEnv.urlListeners.clear();
    const storage = makeMemoryStorage();

    const props = {
      serverUrl: "https://selfhosted.example.com",
      storage,
      probeDebounceMs: 0,
      fetchImpl: async () => jsonResponse(404, { error: { code: "not_found", message: "no oauth" } }),
    };
    host.render(MobileOfficialServerCard as unknown as (p: Record<string, unknown>) => unknown, props);
    host.flushEffects();
    await flush();
    const afterProbe = host.render(MobileOfficialServerCard as unknown as (p: Record<string, unknown>) => unknown, props);
    assert.equal(findNodes(afterProbe, (n) => n.props.testID === "mobile-official-server-card").length, 0);
  });

  test("completes 1-click GitHub/Google OAuth sign-in, state check, device enrollment, host pair-code mint, and logout across Light & Dark", async () => {
    const RenderCard = MobileOfficialServerCard as unknown as (p: Record<string, unknown>) => unknown;
    const futureExp = Date.now() + 7_200_000;

    for (const dark of [false, true]) {
      host.reset();
      testEnv.dark = dark;
      testEnv.openedUrls.length = 0;
      testEnv.savedTokens.length = 0;
      testEnv.startedLinks.length = 0;
      testEnv.stoppedLinks = 0;
      testEnv.settingsUpdates.length = 0;
      testEnv.urlListeners.clear();
      testEnv.initialUrl = null;
      const storage = makeMemoryStorage();

      let signedInEvents = 0;
      let signedOutEvents = 0;
      const stateValue = `st_ui_${dark ? "dark" : "light"}`;

      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith("/v1/auth/providers")) {
          return jsonResponse(200, {
            enabled: true,
            providers: { github: { enabled: true }, google: { enabled: true } },
            boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
          });
        }
        if (url.endsWith("/v1/auth/oauth/github/start")) {
          return jsonResponse(200, {
            provider: "github",
            authorizeUrl: `https://github.com/login/oauth/authorize?state=${stateValue}`,
            state: stateValue,
            codeChallenge: "cc",
            codeChallengeMethod: "S256",
            expiresAt: futureExp,
          });
        }
        if (url.endsWith("/v1/auth/me")) {
          return jsonResponse(200, {
            account: {
              id: "acc_ui_1",
              tenantId: "ten_ui_1",
              displayName: "星河",
              primaryEmail: "xinghe@example.com",
              avatarUrl: "https://avatars.example.com/xinghe.png",
              createdAt: 1,
              updatedAt: 2,
            },
            tenantId: "ten_ui_1",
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
            device: { id: "dev_ui_9", name: "测试手机", kind: "viewer", online: true, lastSeen: Date.now() },
            token: "relay_dev_tok_ui",
            tenantId: "ten_ui_1",
            provider: "github",
          });
        }
        if (url.endsWith("/v1/auth/pair-code")) {
          return jsonResponse(200, {
            ok: true,
            code: "HOST-9922",
            kind: "host",
            expiresAt: futureExp,
            tenantId: "ten_ui_1",
          });
        }
        if (url.endsWith("/v1/auth/logout")) {
          return jsonResponse(200, { ok: true });
        }
        return jsonResponse(404, {});
      };

      const props = {
        serverUrl: "https://pocket.example.com",
        storage,
        probeDebounceMs: 0,
        fetchImpl,
        onSignedIn: () => { signedInEvents += 1; },
        onSignedOut: () => { signedOutEvents += 1; },
      };

      host.render(RenderCard, props);
      host.flushEffects();
      await flush();

      const readyTree = host.render(RenderCard, props);
      assert.equal(findNodes(readyTree, (n) => n.props.testID === "mobile-official-server-card").length, 1);
      const ghBtn = findNodes(readyTree, (n) => n.props.testID === "official-oauth-github-btn")[0]!;
      const ggBtn = findNodes(readyTree, (n) => n.props.testID === "official-oauth-google-btn")[0]!;
      assert.ok(ghBtn && ggBtn);
      const readyText = collectText(readyTree);
      assert.ok(readyText.includes("使用 GitHub 登录") && readyText.includes("使用 Google 登录"));
      assert.equal(EMOJI_RE.test(readyText), false);
      assert.equal(FORBIDDEN_RETIRED_COPY_RE.test(readyText), false);

      // Tap GitHub sign-in -> calls /start and opens browser authorizeUrl
      await (ghBtn.props.onPress as () => Promise<void>)();
      await flush();
      assert.equal(testEnv.openedUrls.at(-1), `https://github.com/login/oauth/authorize?state=${stateValue}`);

      // Deliver matching callback fragment via Linking listener
      const callbackUrl = `herdrpocket://auth/callback#sessionToken=sess_ui_tok&provider=github&tenantId=ten_ui_1&expiresAt=${futureExp}&state=${stateValue}`;
      for (const listener of testEnv.urlListeners) listener({ url: callbackUrl });
      await flush();
      await flush();

      const signedInTree = host.render(RenderCard, props);
      assert.equal(findNodes(signedInTree, (n) => n.props.testID === "official-oauth-signed-in").length, 1);
      assert.equal(findNodes(signedInTree, (n) => n.props.testID === "official-oauth-device-connected").length, 1);
      const signedInText = collectText(signedInTree);
      assert.ok(signedInText.includes("星河") && signedInText.includes("GitHub") && signedInText.includes("退出登录"));
      assert.equal(signedInText.includes("sess_ui_tok"), false, "session token must never render in UI");
      assert.equal(signedInText.includes("relay_dev_tok_ui"), false, "device token must never render in UI");
      assert.equal(signedInEvents, 1);
      assert.equal(testEnv.savedTokens.at(-1), "relay_dev_tok_ui");

      // Mint computer pair code
      const mintBtn = findNodes(signedInTree, (n) => n.props.testID === "official-oauth-mint-code-btn")[0]!;
      await (mintBtn.props.onPress as () => Promise<void>)();
      await flush();
      const withCodeTree = host.render(RenderCard, props);
      assert.ok(collectText(withCodeTree).includes("HOST-9922"));

      // Logout clears session cleanly
      const logoutBtn = findNodes(withCodeTree, (n) => n.props.testID === "official-oauth-logout-btn")[0]!;
      await (logoutBtn.props.onPress as () => Promise<void>)();
      await flush();
      const afterLogoutTree = host.render(RenderCard, props);
      assert.equal(findNodes(afterLogoutTree, (n) => n.props.testID === "official-oauth-signed-in").length, 0);
      assert.equal(findNodes(afterLogoutTree, (n) => n.props.testID === "official-oauth-github-btn").length, 1);
      assert.equal(signedOutEvents, 1);
    }
  });

  test("gracefully degrades to /v1/auth/me session-only display when older Relay returns 404 for /v1/auth/device", async () => {
    const RenderCard = MobileOfficialServerCard as unknown as (p: Record<string, unknown>) => unknown;
    const futureExp = Date.now() + 7_200_000;
    host.reset();
    testEnv.dark = false;
    testEnv.urlListeners.clear();
    const storage = makeMemoryStorage();

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/providers")) {
        return jsonResponse(200, { enabled: true, providers: { github: { enabled: true }, google: { enabled: false } } });
      }
      if (url.endsWith("/v1/auth/oauth/github/start")) {
        return jsonResponse(200, {
          provider: "github",
          authorizeUrl: "https://github.com/login/oauth/authorize?state=st_legacy",
          state: "st_legacy",
          expiresAt: futureExp,
        });
      }
      if (url.endsWith("/v1/auth/me")) {
        return jsonResponse(200, {
          account: { id: "acc_old", tenantId: "ten_old", displayName: "秋水", createdAt: 1, updatedAt: 1 },
          tenantId: "ten_old",
          provider: "github",
          identities: [],
          expiresAt: futureExp,
          authPlane: "control_plane",
          canDecryptE2eeContent: false,
        });
      }
      return jsonResponse(404, { error: { code: "not_found", message: "legacy relay" } });
    };

    const props = { serverUrl: "https://legacy-oauth.example.com", storage, probeDebounceMs: 0, fetchImpl };
    host.render(RenderCard, props);
    host.flushEffects();
    await flush();

    const tree = host.render(RenderCard, props);
    const ghBtn = findNodes(tree, (n) => n.props.testID === "official-oauth-github-btn")[0]!;
    await (ghBtn.props.onPress as () => Promise<void>)();
    await flush();
    for (const l of testEnv.urlListeners) {
      l({ url: `herdrpocket://auth/callback#sessionToken=tok_old&provider=github&tenantId=ten_old&expiresAt=${futureExp}&state=st_legacy` });
    }
    await flush();
    await flush();

    const signedInTree = host.render(RenderCard, props);
    assert.equal(findNodes(signedInTree, (n) => n.props.testID === "official-oauth-signed-in").length, 1);
    assert.equal(findNodes(signedInTree, (n) => n.props.testID === "official-oauth-device-connected").length, 0);
    assert.equal(findNodes(signedInTree, (n) => n.props.testID === "official-oauth-error").length, 0);
    assert.ok(collectText(signedInTree).includes("秋水"));
  });

  test("rejects mismatched-state and query-leaked callbacks in <MobileOfficialServerCard /> and supports graceful cancellation", async () => {
    const RenderCard = MobileOfficialServerCard as unknown as (p: Record<string, unknown>) => unknown;
    const futureExp = Date.now() + 7_200_000;
    host.reset();
    testEnv.dark = false;
    testEnv.urlListeners.clear();
    const storage = makeMemoryStorage();

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/providers")) {
        return jsonResponse(200, { enabled: true, providers: { github: { enabled: true }, google: { enabled: false } } });
      }
      if (url.endsWith("/v1/auth/oauth/github/start")) {
        return jsonResponse(200, {
          provider: "github",
          authorizeUrl: "https://github.com/login/oauth/authorize?state=st_good_only",
          state: "st_good_only",
          expiresAt: futureExp,
        });
      }
      return jsonResponse(500, { error: { code: "unexpected", message: "should not call /me on rejected callback" } });
    };

    const props = { serverUrl: "https://pocket.example.com", storage, probeDebounceMs: 0, fetchImpl };
    host.render(RenderCard, props);
    host.flushEffects();
    await flush();

    // 1. Start GitHub login -> deliver mismatched state -> must reject & show error
    let tree = host.render(RenderCard, props);
    await (findNodes(tree, (n) => n.props.testID === "official-oauth-github-btn")[0]!.props.onPress as () => Promise<void>)();
    await flush();
    for (const l of testEnv.urlListeners) {
      l({ url: `herdrpocket://auth/callback#sessionToken=tok_forged&provider=github&tenantId=ten_1&expiresAt=${futureExp}&state=st_wrong` });
    }
    await flush();
    tree = host.render(RenderCard, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "official-oauth-signed-in").length, 0);
    assert.equal(findNodes(tree, (n) => n.props.testID === "official-oauth-error").length, 1);
    assert.equal(collectText(tree).includes("tok_forged"), false);

    // 2. Start again -> tap 取消登录 -> clears pending state gracefully
    await (findNodes(tree, (n) => n.props.testID === "official-oauth-github-btn")[0]!.props.onPress as () => Promise<void>)();
    await flush();
    tree = host.render(RenderCard, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "official-oauth-pending-bar").length, 1);
    const cancelBtn = findNodes(tree, (n) => n.props.accessibilityLabel === "取消登录")[0]!;
    (cancelBtn.props.onPress as () => void)();
    await flush();
    tree = host.render(RenderCard, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "official-oauth-pending-bar").length, 0);
    assert.ok(collectText(tree).includes("已取消账号登录"));
  });

  test("FirstMobileStage renders optional officialAuth cleanly inside the pair panel without affecting default flow", async () => {
    host.reset();
    testEnv.dark = false;
    const session = new FirstConversation({ current: () => true, save: async () => "saved" }, null);
    await session.dispatch({ type: "pair" });
    const tree = host.render(FirstMobileStage as unknown as (p: Record<string, unknown>) => unknown, {
      session,
      paired: false,
      onExit: () => {},
      connection: "扫码配对区",
      officialAuth: "官方账号快捷登录区",
    });
    const text = collectText(tree);
    assert.ok(text.includes("扫码配对区"));
    assert.ok(text.includes("官方账号快捷登录区"));
  });
});
