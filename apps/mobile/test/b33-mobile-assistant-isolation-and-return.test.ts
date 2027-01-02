/**
 * B33 Mobile Assistant Isolation, Multi-Account Avatar, Return Loop & Sheet Geometry Regression Suite:
 * 1. Distinct multi-assistant/multi-account avatar resolution (no colliding "小" fallbacks; real main avatar in switcher).
 * 2. Context isolation & race-condition fencing across conversation switching, pairing changes, and async retries.
 * 3. Sheet scrim geometry (interactive dismiss scrim strictly above card, never full-screen behind content) &
 *    short-viewport scrolling/pinned footer (640 / 720 / 768) preventing half-exposed create buttons.
 * 4. Explicit bidirectional return buttons (WCAG 2.2 >= 44pt target height).
 * 5. Single official assistant entry contract (no dual-track UI switch).
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { SocialPhoneAccount, SocialPhoneAssistantIdentity, SocialPhoneThread } from "@herdr-pocket/protocol";
import { collectText, flattenStyle, type RenderedNode, createVirtualZustandSource, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource, findNodes, installMobileTsxHooks } from "./_tsxRenderHelper.mjs";
import { resolveDistinctAssistantGlyph } from "../src/lib/mobilePhoneAvatars.ts";
import { resolvePocketSheetMaxHeight } from "../src/lib/sheetSwipe.ts";

test("1. Multi-assistant fallback glyphs stay distinct for shared prefixes and never emit emoji", () => {
  const names = ["小羊", "小鹿", "小狐", "小橘", "小獭"];
  const glyphs = names.map((n) => resolveDistinctAssistantGlyph(n));
  assert.deepEqual(glyphs, ["羊", "鹿", "狐", "橘", "獭"]);
  assert.equal(new Set(glyphs).size, names.length);
  assert.equal(resolveDistinctAssistantGlyph("老陈"), "陈");
  assert.equal(resolveDistinctAssistantGlyph("阿明"), "明");
  assert.equal(resolveDistinctAssistantGlyph("设计"), "设");
  assert.equal(resolveDistinctAssistantGlyph("   "), "助");
  assert.equal(resolveDistinctAssistantGlyph(undefined), "助");
});

test("2. Social mailbox & connector scopes strictly isolate multi-account contexts", async () => {
  const { scopedPhoneConnectors } = await import("../src/lib/mobilePhoneOwnership.ts");
  const { mobilePhoneSocialMailbox, phoneSeats } = await import("../src/lib/mobilePhoneTeam.ts");

  const identities: SocialPhoneAssistantIdentity[] = [
    { id: "main", kind: "main", name: "小羊", roleLabel: "主助理", connectedChannels: ["feishu"], accounts: [] },
    { id: "bot-deer", kind: "project", name: "小鹿", roleLabel: "专项助理", generationUid: "gen-deer-1", connectedChannels: ["feishu"], accounts: [] },
  ];
  const [mainSeat, deerSeat] = phoneSeats("小羊", [], identities);
  const accounts: SocialPhoneAccount[] = [
    { id: "acc-main", bindingId: "b-main", connectorId: "c-main", assistantId: "main", channel: "feishu", channelLabel: "飞书", botName: "主号", enabled: true, liveState: "connected", ownerPaired: true, updatedAt: 1 },
    { id: "acc-deer", bindingId: "b-deer", connectorId: "c-deer", assistantId: "bot-deer", channel: "feishu", channelLabel: "飞书", botName: "鹿号", enabled: true, liveState: "connected", ownerPaired: true, updatedAt: 2 },
  ];
  const threads: SocialPhoneThread[] = [
    { id: "t-main", assistantId: "main", bindingId: "b-main", connectorId: "c-main", channel: "feishu", channelLabel: "飞书", roomId: "r-main", chatType: "dm", title: "主对话", avatarInitial: "主", senderSummary: "主人", snippet: "hi", unreadCount: 0, status: "replied", takenOver: false, lastMessageAt: 1, updatedAt: 1, messages: [] },
    { id: "t-deer", assistantId: "bot-deer", bindingId: "b-deer", connectorId: "c-deer", channel: "feishu", channelLabel: "飞书", roomId: "r-deer", chatType: "dm", title: "鹿对话", avatarInitial: "鹿", senderSummary: "主人", snippet: "yo", unreadCount: 1, status: "unreplied", takenOver: false, lastMessageAt: 2, updatedAt: 2, messages: [] },
  ];

  const mainBox = mobilePhoneSocialMailbox(mainSeat!, true, threads, accounts);
  assert.deepEqual(mainBox.remoteSocialThreads.map((t) => t.id), ["t-main"]);

  const deerBox = mobilePhoneSocialMailbox(deerSeat!, true, threads, accounts);
  assert.deepEqual(deerBox.remoteSocialThreads.map((t) => t.id), ["t-deer"]);

  const unauthDeerBox = mobilePhoneSocialMailbox({ ...deerSeat!, generationUid: undefined, authorized: false }, true, threads, accounts);
  assert.deepEqual(unauthDeerBox.remoteSocialThreads, []);

  assert.deepEqual(scopedPhoneConnectors("main", undefined, accounts).map((c) => c.id), ["c-main"]);
  assert.deepEqual(scopedPhoneConnectors("bot-deer", undefined, accounts).map((c) => c.id), ["c-deer"]);
});


const host = createInteractiveReactHost();
const app = {
  host,
  settings: { server: "https://pocket.example.com", deviceId: "first", textScale: 1, assistantCustomName: "小羊", mobileUiV3: true, mobileUiClassicLocked: false },
  projects: [
    { bot: { projectId: "deer", name: "小鹿", avatarId: "deer-design", updatedAt: 2 }, counts: { needs_you: 0 } },
    { bot: { projectId: "fox", name: "小狐", updatedAt: 1 }, counts: { needs_you: 1 } },
  ],
  insets: { top: 24, bottom: 0, left: 0, right: 0 },
  viewport: { width: 390, height: 640 },
  keyboard: { keyboardOpen: false, keyboardHeight: 0 },
};
const NS = "b33-assistant-isolation";
Object.assign(globalThis, { [NS]: app, [NS + "-host"]: host });
const prelude = `const app = globalThis["${NS}"];`;
// Only native services and unrelated peripheral components are replaced. Use the real
// collaboration store, HTTP clients, failure cards, switcher, sheet and hub together.
const tags = (names: string) => names.split(" ").map(name => `export const ${name}="${name}";`).join("\n");
const stubs: Record<string, string> = {
  react: createVirtualReactHostSource(NS + "-host"),
  "react/jsx-runtime": createVirtualJsxRuntimeSource(),
  zustand: createVirtualZustandSource(),
  "react-native": prelude + tags("View Pressable Modal ScrollView TextInput Image Text ActivityIndicator FlatList") + `
    export const StyleSheet = { create: x=>x, hairlineWidth:1, absoluteFill:{position:"absolute",top:0,left:0,right:0,bottom:0} };
    export const useWindowDimensions=()=>app.viewport, Platform={OS:"android", select:m=>m.android??m.default};
    export const Keyboard={dismiss(){}}, AppState={currentState:"active"}, PanResponder={create:()=>({panHandlers:{}})};
    export const Easing={in:x=>x,out:x=>x,cubic:x=>x};
    export const Animated={View:"AnimatedView", Value:class {setValue(){} stopAnimation(){}},
      timing:()=>({}), spring:()=>({}), parallel:()=>({start:done=>done?.({finished:true})})};`,
  "react-native-safe-area-context": prelude + "export const useSafeAreaInsets=()=>app.insets;",
  "react-native-reanimated": "export default {}; export const Easing={bezier:()=>x=>x}, FadeIn={duration:()=>({})};",
  "react-native-paper": tags("Text"),
  "@expo/vector-icons": tags("MaterialCommunityIcons"),
  "expo-router": prelude + `export const Redirect="Redirect", useIsFocused=()=>true, useLocalSearchParams=()=>({}), useFocusEffect=()=>{};`,
  "expo-clipboard": "", "expo-linking": "", "expo-haptics": "",
  theme: `import {makePalette} from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
    ${prelude} export const usePalette=()=>makePalette(app.host.isDark());`,
  pocketMotion: "export const useReducedMotionFlag=()=>true, triggerCommitHaptic=()=>{}, resolveTactilePressScale=()=>1;",
  useKeyboardState: prelude + "export const useKeyboardState=()=>app.keyboard, bumpKeyboardShowSeq=()=>{};",
  store: prelude + `import {create} from "zustand";
    export const useSettings=create(()=>app.settings), useLive=create(()=>({agents:{},devices:[],link:"online"})),
      allAgents=()=>[], findAgent=()=>null;`,
  assistant: `import {create} from "zustand";
    export const useAssistant=create(()=>({items:[],reminders:[],loaded:true})), useAssistantDraft=create(()=>({draft:""}));`
    + tags("assistantRequest buildMobileAssistantSourceDeviceHint clearAssistant decideAction getAssistantItemRenderKey hydrateWarmAssistantSnapshot loadAssistant sendToAssistant stopAssistantTurn"),
  assistantConfig: `import {create} from "zustand"; export const useAssistantConfig=create(()=>({config:{models:[]},memories:[]})), loadConfig=async()=>{},loadMemories=async()=>{};`,
  mobileProjectBotClient: prelude + `import {create} from "zustand";
    export const useMobileProjectBots=create(()=>({overview:{projects:app.projects}})), loadMobileProjectBotOverview=async()=>{};`,
  auth: "export const loadToken=async()=>null;",
  mock: `export {isMockServer} from "${new URL("../src/lib/mockFlag.ts", import.meta.url).href}";`,
  routerReadiness: "export const mobileRouter={};",
  useSessionInbox: tags("reviewSchedule"),
  MobileCollabBotSpacePicker: tags("MobileCollabBotLinkedSpaceChips MobileCollabBotSpaceEditorCard buildMobileLinkedSpaceSettingsPatch"),
  PocketMobileComposerShell: tags("PocketBreathingWaitDots PocketMobileComposerShell"),
  MobileHeaderQuotaButton: tags("MobileHeaderQuotaButton"),
  MobileStandaloneMemoModal: tags("MobileStandaloneMemoModal"),
  MobileOnboardingPhoneCard: tags("MobileSinglePhoneEntryButton consumePendingMobilePhoneLaunch subscribePendingMobilePhoneLaunch"),
  PocketKeyboardAvoidingView: tags("PocketKeyboardAvoidingView"),
  IconTile: tags("IconTile"), icons: tags("CuteIcon"),
  teaHouse: `import {create} from "zustand"; export const useTeaHouse=create(()=>({setActiveRoom(){}}));`,
  teaHouseHelpers: tags("resolveTeaProfileAvatarOption normalizeMobileTeaInviteUrl"),
  useMobilePhoneSnapshot: `export const useMobilePhoneSnapshot=()=>({remoteSocialThreads:[],remoteAccounts:[],remoteAssistants:[],recentActivity:[],socialPhoneStatus:"ready"});`,
  mobilePhoneTeamSession: "export const useMobilePhoneTeam=()=>({rooms:[]});",
  "./mobilePhoneTeam": tags("MobileTeamPane MobileTeamRoomRow MobileTeamSeats"),
  MobilePhoneHistory: tags("mobileHistorySource"),
  MobilePhoneDirectoryPane: tags("MobilePhoneDirectoryPane") + "export const resolveMobilePhoneUnifiedBottomTabs=()=>[];",
  MobileLivingCompanion: tags("CompanionPickerSheet MobileLivingCompanion") + "export const resolveMobileCompanionStaticPoster=()=>null;",
  MobilePhoneSkinShowcase: tags("MobilePhoneSkinShowcase MobilePhoneWallpaperBackdrop"),
  MobilePhoneThreadPane: tags("MobilePhoneInboxPane MobilePhoneThreadPane MobilePhoneUpdateDetailPane"),
  assistantAttachments: tags("MOBILE_ASSISTANT_MAX_IMAGES addAssistantPictures buildMobileAssistantImageSubmission evictMobileAssistantAttachmentUri getCachedMobileAssistantAttachmentUri getMobileAssistantAttachmentCacheEpoch loadMobileAssistantAttachmentUri requestMobileMediaSignedUrl subscribeMobileAssistantAttachmentCacheEpoch toMobileAssistantLightboxItems"),
  ui: tags("IconTile PageBackground PocketToast SendPill"),
  voice: "export const useVoice=fn=>fn({status:'idle'}), dismissCallMessage=()=>{}, startCall=()=>{};",
  agents: tags("openAgent"), chat: "export const mdStyles=()=>({});", md: tags("Md"),
  CallScreen: tags("CallBar CallScreen"), notice: tags("AgentLink MobileInlineExtras NoticeBubble"),
  MobilePluginSetupCard: tags("MobilePluginSetupCard readMobilePluginSetupCard"),
  MobileProjectBotProxyCard: tags("MobileInlineProjectProxyReceipt"),
  reminders: tags("RemindersSheet"), attach: tags("canPickImages pickImages"),
  useMobileBottomBoundary: "export const useMobileBottomBoundary=()=>({});",
  MobileMuseElements: tags("CalmWaitingBubble ComposerSwipeDismissSurface FeatheredStreamText FloatingLiveStatusPill SpringMessageActionBar"),
};
for (const name of ["MobileSinglePhoneEntryButton", "MobilePhoneJournalTab", "MobilePhoneMemoTab", "MobileLightboxModal",
  "MobileTextSelectModal", "MobileAssistantActionCard", "MobileConnectorSetupCard", "MobileQuietBackgroundNoticeGroup",
  "AssistantTraceAction", "MobileChannelOriginMicro", "MobileAssistantMediaAttachments"]) stubs[name] = tags(name);
installMobileTsxHooks({
  namespace: NS, stubs,
  resolveOverride(specifier) {
    const name = specifier.slice(specifier.lastIndexOf("/") + 1);
    if (specifier.startsWith(".") && Object.hasOwn(stubs, name)) return { url: `virtual-${NS}:${name}`, shortCircuit: true };
  },
});

type Tree = (RenderedNode | string)[];
function mount(component: unknown, props: Record<string, unknown> = {}) {
  return host.render(component as (p: Record<string, unknown>) => unknown, props);
}
function one(tree: Tree, match: (n: RenderedNode) => boolean, label: string) {
  const nodes = findNodes(tree, match);
  assert.equal(nodes.length, 1, label);
  return nodes[0]!;
}
const byId = (tree: Tree, id: string) => one(tree, n => n.props.testID === id, id);
const style = (node: RenderedNode) => flattenStyle(node.props.style);
function press(node: RenderedNode) {
  assert.ok(!node.props.disabled, String(node.props.testID));
  (node.props.onPress as () => void)();
}
function checkCopy(tree: Tree) {
  const labels = findNodes(tree, () => true).flatMap(n => [n.props.accessibilityLabel, n.props.placeholder]).join(" ");
  assert.doesNotMatch(collectText(tree) + labels, /连接器|定时与连接|工具箱|茶话会|社交账号|茶友|茶桌|配置|\p{Extended_Pictographic}/u);
}
function assertPinned(tree: Tree, id: string) {
  const button = byId(tree, id);
  assert.equal(findNodes(tree, n => n.tag === "ScrollView" && findNodes(n.children, c => c === button).length > 0).length, 0,
    id + " must be outside every scroll viewport");
  return button;
}
const { makePalette } = await import("../src/theme/tokens.ts");
const { PocketSheet } = await import("../src/components/pocket.tsx");

test("3. PocketSheet scrim sits strictly above sheet card, derives maxHeight from measured safe height without magic clamps, and zero hardcoded fallback colors", async () => {
  // Short 640px viewport with soft keyboard open (and even tighter split-screen/IME cases): never forces 240px floor!
  assert.equal(resolvePocketSheetMaxHeight("88%", 640 - 24 - 280), Math.floor(336 * 0.88));
  assert.equal(resolvePocketSheetMaxHeight("88%", 180), Math.floor(180 * 0.88));
  assert.ok(Number(resolvePocketSheetMaxHeight("88%", 180)) <= 180);
  assert.equal(resolvePocketSheetMaxHeight(500, 320), 320);
  assert.equal(resolvePocketSheetMaxHeight(200, 320), 200);
  assert.equal(resolvePocketSheetMaxHeight("88%", 0), "88%");
  assert.equal(resolvePocketSheetMaxHeight("76%", 720), Math.floor(720 * 0.76));

  const { ExpSheet, warmPocketSheetModule } = await import("../src/components/experimental/ExperimentalAssistantSheets.tsx");
  const { MobileAssistantPhoneSheet } = await import("../src/components/MobileAssistantPhoneSheet.tsx");
  const { resolveMobilePhoneSheetLayout } = await import("../src/lib/mobilePhoneDefaultTheme.ts");
  const dismiss = (tree: Tree) => one(tree, n => n.props.accessibilityLabel === "关闭" && n.props.accessibilityRole === "button", "close scrim");
  function shrinkable(tree: Tree) {
    const scroll = one(tree, n => n.tag === "ScrollView", "sheet scroll");
    assert.equal(style(scroll).minHeight, 0);
    assert.equal(style(scroll).flexShrink, 1);
  }
  for (const dark of [false, true]) {
    host.setDark(dark);
    const p = makePalette(dark);
    let closed = 0;
    const props = { visible: true, title: "团队与对话", children: "助理", onDismiss: () => { closed++; } };
    host.reset();
    const fallback = mount(ExpSheet, props);
    const [shade, card] = fallback[0]!.children as RenderedNode[];
    assert.equal(style(fallback[0]!).backgroundColor, p.scrim);
    assert.equal(style(card!).backgroundColor, p.surface);
    assert.equal(style(card!).borderColor, p.divider);
    assert.equal(dismiss(fallback), shade);
    assert.equal(style(shade!).flex, 1);
    shrinkable(fallback);
    press(shade!);
    assert.equal(closed, 1);
    host.reset();
    const phone = mount(MobileAssistantPhoneSheet, { ...props, palette: p, assistantName: "小羊" });
    const chassis = byId(phone, "mobile-assistant-phone-sheet");
    const frame = byId(phone, "mobile-assistant-phone-kav");
    const close = one(phone, n => n.props.accessibilityLabel === "关闭助理的手机遮罩", "phone scrim");
    assert.equal(frame.children[0], close);
    assert.equal(frame.children[1], chassis);
    const layout = resolveMobilePhoneSheetLayout({ viewportWidth: app.viewport.width, topInset: app.insets.top, bottomInset: app.insets.bottom });
    assert.equal(style(close).position, undefined);
    assert.equal(style(close).width, "100%");
    assert.equal(style(close).height, layout.topOffset);
    assert.equal(style(chassis).width, layout.sheetWidth);
    press(close);
    assert.equal(closed, 2);
  }

  assert.equal(await warmPocketSheetModule(), PocketSheet);
  // Measured height already excludes safe area + IME under adjustResize.
  for (const [height, keyboardHeight, percent] of [[640, 280, 88], [720, 0, 99], [768, 0, 10]] as const) {
    host.reset();
    app.viewport.height = height;
    app.keyboard = { keyboardOpen: keyboardHeight > 0, keyboardHeight };
    let visible = true;
    const render = () => mount(ExpSheet, { visible, title: "团队与对话", maxHeight: `${percent}%`, children: "助理", onDismiss: () => { visible = false; } });
    let tree = render();
    host.flushEffects();
    const backdrop = one(tree, n => style(n).backgroundColor === makePalette(host.isDark()).scrim, "visual scrim");
    assert.equal(style(backdrop).position, "absolute");
    assert.equal(backdrop.props.pointerEvents, "none");
    assert.equal(backdrop.children.length, 0);
    const wrapper = one(tree, n => typeof n.props.onLayout === "function" && !n.props.accessibilityViewIsModal, "usable bounds");
    assert.equal(style(wrapper).marginTop, app.insets.top);
    const usable = height - app.insets.top - keyboardHeight;
    (wrapper.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { height: usable } } });
    tree = render();
    const close = dismiss(tree);
    const card = one(tree, n => n.props.accessibilityViewIsModal === true, "sheet card");
    one(tree, n => n.children[0] === close && n.children[1] === card, "scrim immediately before card");
    assert.equal(style(close).flex, 1);
    assert.equal(style(close).position, undefined);
    assert.equal(style(card).maxHeight, Math.floor(usable * percent / 100));
    shrinkable(tree);
    press(close);
    assert.equal(visible, false);
    assert.deepEqual(render(), []);
  }
});

test("4. MobileTopicSwitchSheet renders main avatar, return label, and pins create-room action in footer", async () => {
  host.reset();
  host.setDark(false);
  const { MobileTopicSwitchSheet } = await import("../src/components/MobileTopicSwitchSheet.tsx");
  const mainAvatarCalls: number[] = [];
  let backToMain = 0;
  let openedCreate = 0;
  const tree = host.render(MobileTopicSwitchSheet as unknown as (p: Record<string, unknown>) => unknown, {
    visible: true,
    palette: makePalette(false),
    assistantName: "小羊",
    statusLine: "随时待命",
    activeRoomId: "direct:deer",
    projects: app.projects,
    rooms: [{ roomId: "direct:deer", name: "小鹿", kind: "direct", directBotId: "deer", memberBotIds: ["deer"], leadBotId: "deer", replyMode: "lead" }],
    renderMainAvatar: (sz: number) => {
      mainAvatarCalls.push(sz);
      return { $$type: "el", type: "MainAvatar", props: { size: sz } };
    },
    onSelectMain: () => { backToMain += 1; },
    onSelectDirectBot: () => { },
    onSelectRoom: () => { },
    onOpenCreateRoom: () => { openedCreate += 1; },
    onDismiss: () => { },
  });

  assert.deepEqual(mainAvatarCalls, [36], "main row must render the real companion avatar");
  const mainRow = findNodes(tree, (n) => n.props.testID === "mobile-topic-item-main")[0]!;
  assert.equal(mainRow.props.accessibilityLabel, "返回 小羊 主对话", "when inside a direct room, main row announces clear return action");
  (mainRow.props.onPress as () => void)();
  assert.equal(backToMain, 1);

  checkCopy(tree);
  const deer = byId(tree, "mobile-topic-item-bot-deer");
  const fox = byId(tree, "mobile-topic-item-bot-fox");
  assert.equal(findNodes([deer], n => n.tag === "Image" && Boolean(n.props.source)).length, 1);
  assert.equal(findNodes([fox], n => n.tag === "Text" && collectText([n]) === "狐").length, 1);
  assert.equal(findNodes([mainRow], n => n.tag === "MainAvatar").length, 1);
  const createBtn = assertPinned(tree, "mobile-topic-create-room-btn");
  press(createBtn);
  assert.equal(openedCreate, 1);
});

// A request remains pending until the test releases that specific response. No real
// transport, wall-clock waits or implementation-dependent microtask counts.
async function withRelay(run: (take: (method: string, path: string) => Promise<PendingRequest>) => Promise<void>) {
  const original = globalThis.fetch;
  const pending: PendingRequest[] = [];
  const unresolved = new Set<PendingRequest>();
  globalThis.fetch = (url, init) => new Promise(resolve => {
    const request = {
      url: String(url), method: init?.method,
      body: init?.body ? JSON.parse(String(init.body)) : null,
      reply(status: number, data: unknown) { unresolved.delete(request); resolve(Response.json(data, { status })); },
    };
    pending.push(request);
    unresolved.add(request);
  });
  try {
    await run(async (method, path) => {
      await settled();
      const next = pending.shift();
      assert.ok(next, `missing ${method} ${path}`);
      assert.equal(next.method, method);
      assert.equal(next.url, app.settings.server + path);
      return next;
    });
    assert.equal(pending.length, 0, "unexpected relay request");
    assert.equal(unresolved.size, 0, "unfinished relay request");
  } finally {
    for (const request of unresolved) request.reply(503, {});
    await settled();
    globalThis.fetch = original;
  }
}
type PendingRequest = {
  url: string; method?: string; body: Record<string, unknown> | null;
  reply: (status: number, data: unknown) => void;
};
const settled = () => new Promise<void>(resolve => setImmediate(resolve));

test("5. AssistantConversationStrip fences stale async errors and ExperimentalAssistantHub enforces single official surface", async (t) => {
  // The client persists deletion markers: do not read or write the machine's WebStorage.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
    host.reset();
  });
  const { ExperimentalAssistantHub } = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
  const { AssistantConversationStrip } = await import("../src/components/experimental/AssistantConversationStrip.tsx");
  const { default: AssistantScreen } = await import("../src/app/(tabs)/index.tsx");
  const { default: AssistantLink } = await import("../src/app/assistant.tsx");
  const { useMobileBotCollaboration: rooms, BOT_ROOMS_API_PATH } = await import("../src/lib/mobileBotCollaborationClient.ts");
  const { BOT_DIRECT_ROOM_PATH, botRoomRetryPath } = await import("@herdr-pocket/protocol");
  const [deer, fox] = app.projects.map(({ bot }) => ({
    roomId: `direct:${bot.projectId}`, name: bot.name, kind: "direct" as const, directBotId: bot.projectId,
    leadBotId: bot.projectId, memberBotIds: [bot.projectId], replyMode: "lead" as const,
  }));
  assert.ok(deer && fox);
  const history = (roomId: string) => [
    { roomId, id: "q", messageId: "q", runId: "run", ts: 1, createdAt: 1, role: "user" as const, text: roomId + " 专属提问" },
    {
roomId, id: "failed", messageId: "failed", runId: "run", ts: 2, createdAt: 2, role: "bot" as const, text: "未能完成",
      runStatus: "failed" as const, replyToMessageId: "q"
},
  ];
  const select = (id: string | null) => rooms.getState().setActiveRoomId(id);
  const errors: string[] = [];
  const render = () => mount(ExperimentalAssistantHub, {
    assistantName: "小羊", palette: makePalette(host.isDark()), online: true, busy: false,
    renderChatBody: () => "主对话内容", renderCompanion: (size: number) => ({ $$type: "el", type: "Companion", props: { size } }),
    renderComposer: () => null, onError: (message: string) => errors.push(message),
  });
  const tap = (id: string) => press(byId(render(), id));
  const absent = (id: string) => assert.equal(findNodes(render(), n => n.props.testID === id).length, 0, id);
  const input = () => byId(render(), "experimental-room-input");
  const retry = "experimental-room-failed-failed-retry-btn";
  const switchModel = "experimental-room-failed-failed-switch-model-btn";
  const option = "mobile-switch-model-option-follow_main";

  host.reset();
  rooms.getState().reset();
  rooms.setState({ rooms: [deer, fox], messagesByRoom: { [deer.roomId]: history(deer.roomId), [fox.roomId]: history(fox.roomId) } });
  assert.equal(one(mount(AssistantLink), n => n.tag === "Redirect", "assistant link").props.href, "/");
  select(deer.roomId);
  for (const dark of [false, true]) {
    host.reset();
    host.setDark(dark);
    // Legacy locked preferences must not turn the home entry into a fallback.
    app.settings.mobileUiV3 = !dark;
    app.settings.mobileUiClassicLocked = dark;
    const home = mount(AssistantScreen);
    assert.equal(style(byId(home, "experimental-assistant-hub")).backgroundColor, makePalette(dark).page);
    const back = byId(home, "experimental-room-back-main-btn");
    assert.equal(back.props.accessibilityLabel, "返回 小羊 主对话");
    assert.equal(back.props.accessibilityRole, "button");
    assert.ok(Number(style(back).minHeight) >= 44);
    assert.doesNotMatch(collectText(home), /实验版|切换版本|旧版/);

    host.reset();
    tap("experimental-team-btn");
    const team = render();
    const body = byId(team, "experimental-team-sheet-body");
    assert.ok(collectText(team).includes("团队与对话"));
    assert.equal(one([byId(team, "experimental-team-main-row")], n => n.tag === "Companion", "main avatar").props.size, 40);
    checkCopy([body]);
    const add = assertPinned(team, "experimental-team-add-room");
    assert.equal(style(add).backgroundColor, makePalette(dark).surface2);
    press(add);
    absent("experimental-team-add-room");
    assert.ok(byId(render(), "experimental-create-room-name"));
    press(one([byId(render(), "experimental-team-sheet-body")], n => n.tag === "Pressable" && collectText([n]) === "取消", "cancel creation"));
    assertPinned(render(), "experimental-team-add-room");
    tap("experimental-team-main-row");
    absent("experimental-team-sheet-body");
    assert.equal(rooms.getState().activeRoomId, null);
    assert.ok(collectText(render()).includes("主对话内容"));
    // Decluttered 52dp single-row header omits legacy workspace pill while keeping NeedsYou bell
    absent("experimental-workspace-pill");
    tap("experimental-needs-bell-btn");
    const needs = render();
    checkCopy(needs);
    assert.ok(collectText(needs).includes("需要你"));
    press(one(needs, n => n.props.accessibilityLabel === "关闭", "close attention sheet"));
    select(deer.roomId);
  }

  const renderStrip = () => {
    const activeId = rooms.getState().activeRoomId;
    const activeBot = activeId === deer.roomId ? "deer" : activeId === fox.roomId ? "fox" : "main";
    return mount(AssistantConversationStrip, {
      palette: makePalette(host.isDark()),
      name: "小羊",
      active: activeBot,
      renderMain: (size: number) => ({ $$type: "el", type: "Companion", props: { size } }),
      onMore: () => {},
      onError: (message: string) => errors.push(message),
    });
  };
  const tapStrip = (id: string) => press(byId(renderStrip(), id));

  await withRelay(async take => {
    tap("experimental-room-back-main-btn");
    assert.equal(rooms.getState().activeRoomId, null);
    assert.ok(collectText(render()).includes("主对话内容"));
    host.reset();
    checkCopy([byId(renderStrip(), "assistant-conversations")]);
    const direct = BOT_ROOMS_API_PATH + "/direct";
    tapStrip("assistant-conversation-deer");
    const older = await take("POST", direct);
    assert.equal(older.body?.botId, "deer");
    tapStrip("assistant-conversation-fox");
    const latest = await take("POST", direct);
    assert.equal(latest.body?.botId, "fox");
    older.reply(503, { error: "stale" });
    await settled();
    assert.deepEqual(errors, []);
    assert.deepEqual(byId(renderStrip(), "assistant-conversation-fox").props.accessibilityState, { selected: false, busy: true });
    latest.reply(503, { error: "newest" });
    await settled();
    assert.deepEqual(errors.splice(0), ["暂时无法打开这位助理的对话，请重试"]);

    tapStrip("assistant-conversation-deer");
    const late = await take("POST", direct);
    tapStrip("assistant-conversation-fox");
    (await take("POST", direct)).reply(200, { room: fox, messages: history(fox.roomId) });
    await settled();
    late.reply(200, { room: deer, messages: history(deer.roomId) });
    await settled();
    host.reset();
    assert.equal(rooms.getState().activeRoomId, fox.roomId);
    assert.ok(collectText(render()).includes(fox.roomId + " 专属提问"));
    assert.ok(!collectText(render()).includes(deer.roomId + " 专属提问"));

    // Same ids in both rooms: neither a late draft edit nor a legacy retry fallback
    // can populate the new room. A current failure must still reach its owner.
    const edit = input().props.onChangeText as (text: string) => void;
    edit("小狐草稿");
    assert.equal(input().props.value, "小狐草稿");
    tap(retry);
    const lateRetry = await take("POST", botRoomRetryPath(fox.roomId));
    assert.equal(lateRetry.body?.messageId, "q");
    assert.equal(lateRetry.body?.runId, "run");
    assert.equal(byId(render(), retry).props.disabled, true);
    select(deer.roomId);
    edit("过期修改");
    assert.equal(input().props.value, "");
    assert.equal(byId(render(), retry).props.disabled, false, "new room gets a fresh retry state");
    tap(retry);
    const ownRetry = await take("POST", botRoomRetryPath(deer.roomId));
    lateRetry.reply(404, {});
    await settled();
    assert.deepEqual(errors, []);
    assert.equal(input().props.value, "");
    assert.equal(byId(render(), retry).props.disabled, true);
    ownRetry.reply(409, { error: { message: "小鹿仍在处理" } });
    await settled();
    assert.deepEqual(errors.splice(0), ["小鹿仍在处理"]);
    assert.equal(byId(render(), retry).props.disabled, false);
    select(fox.roomId);
    assert.equal(input().props.value, "小狐草稿");

    // Leave and re-enter the same room: older closures still carry an invalid visit.
    tap(retry);
    const beforeReturn = await take("POST", botRoomRetryPath(fox.roomId));
    select(null);
    select(fox.roomId);
    beforeReturn.reply(409, { error: { message: "离开前的重试" } });
    await settled();
    assert.deepEqual(errors, []);
    assert.equal(input().props.value, "小狐草稿");

    // Switching model actually goes through profile revision + PATCH + retry.
    tap(switchModel);
    tap(option);
    const profile = BOT_DIRECT_ROOM_PATH + "/fox/profile";
    (await take("GET", profile)).reply(200, { profile: { revision: "current" } });
    const patch = await take("PATCH", profile);
    assert.deepEqual(patch.body, { executionMode: "follow_main", revision: "current" });
    patch.reply(200, {});
    const retryAfterSwitch = await take("POST", botRoomRetryPath(fox.roomId));
    assert.equal(byId(render(), option).props.disabled, true);
    app.settings.deviceId = "second";
    assert.equal(input().props.value, "");
    absent(option);
    assert.equal(byId(render(), retry).props.disabled, false, "same room id under a new pairing remounts the active view");
    tap(switchModel);
    retryAfterSwitch.reply(409, { error: { message: "过期模型回包" } });
    await settled();
    assert.deepEqual(errors, []);
    assert.equal(byId(render(), option).props.disabled, false, "old reply must not close the new model picker");
    tap("experimental-room-back-main-btn");
    absent(option);
    assert.ok(collectText(render()).includes("主对话内容"));
    // Also exercise the standalone view's callback fence without the hub's remount
    // safety net: reusing a message id must not clear the second room's pending flag.
    host.reset();
    const { ExperimentalActiveRoomView } = await import("../src/components/experimental/ExperimentalActiveRoomView.tsx");
    const roomView = (room: typeof fox) => mount(ExperimentalActiveRoomView, {
      activeRoom: room, assistantName: "小羊", palette: makePalette(true), scale: 1, focused: false,
      onError: (message: string) => errors.push(message),
    });
    select(deer.roomId);
    roomView(deer);
    host.flushEffects();
    press(byId(roomView(deer), retry));
    const first = await take("POST", botRoomRetryPath(deer.roomId));
    select(fox.roomId);
    roomView(fox);
    host.flushEffects();
    press(byId(roomView(fox), retry));
    const second = await take("POST", botRoomRetryPath(fox.roomId));
    first.reply(409, { error: { message: "旧房间重试" } });
    await settled();
    assert.deepEqual(errors, []);
    assert.equal(byId(roomView(fox), retry).props.disabled, true, "stale finally must not clear current progress");
    second.reply(409, { error: { message: "当前房间重试" } });
    await settled();
    assert.equal(byId(roomView(fox), retry).props.disabled, false);
    assert.deepEqual(errors.splice(0), ["当前房间重试"]);

    press(byId(roomView(fox), switchModel));
    press(byId(roomView(fox), option));
    const slowProfile = await take("GET", profile);
    select(deer.roomId);
    roomView(deer);
    host.flushEffects();
    press(byId(roomView(deer), switchModel));
    slowProfile.reply(409, { error: { message: "旧房间加载失败" } });
    await settled();
    assert.deepEqual(errors, []);
    assert.equal(byId(roomView(deer), option).props.disabled, false, "prior model request cannot dismiss another room's sheet");
  });
});
