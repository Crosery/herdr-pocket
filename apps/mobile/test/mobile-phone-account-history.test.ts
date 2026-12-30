import assert from "node:assert/strict";
import test from "node:test";
import type { SocialPhoneAccount, SocialPhoneThread } from "@herdr-pocket/protocol";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  createVirtualZustandSource, findNodes, installMobileTsxHooks, type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const listeners = new Set<() => void>();
const fixture = { token: Promise.resolve("fixture"), app: {
  currentState: "active", addEventListener: (_: string, listener: () => void) => {
    listeners.add(listener); return { remove: () => listeners.delete(listener) };
  },
} };
Object.assign(globalThis, { accountHistoryHost: host, accountHistory: fixture });
installMobileTsxHooks({ namespace: "mobile-phone-account-history", stubs: {
  zustand: createVirtualZustandSource(), react: createVirtualReactHostSource("accountHistoryHost"),
  "react/jsx-runtime": createVirtualJsxRuntimeSource(),
  "react-native": `export const AppState=globalThis.accountHistory.app,Pressable='button',ScrollView='scroll',
    TextInput='input',View='view',Image='img',Modal='modal',StyleSheet={create:s=>s,hairlineWidth:1},
    useWindowDimensions=()=>({width:390,height:800});`,
  "react-native-paper": "export const Text='text';", "@expo/vector-icons": "export const MaterialCommunityIcons='icon';",
  "react-native-safe-area-context": "export const useSafeAreaInsets=()=>({top:0,left:0,right:0,bottom:0});",
  "../theme/tokens": "export const fonts={};",
  "../theme/pocketMotion": "export const resolveTactilePressScale=()=>1,triggerCommitHaptic=()=>{},useReducedMotionFlag=()=>true;",
  "../lib/assistant": "export const useAssistant=f=>f({items:[],reminders:[],teaHouseEnabled:false});",
  "../lib/assistantAttachments": "export const getCachedMobileAssistantAttachmentUri=()=>null,loadMobileAssistantAttachmentUri=()=>null;",
  "../lib/assistantConfig": `const state={config:{connectors:[]},memories:[]};
    export const useAssistantConfig=Object.assign(f=>f(state),{getState:()=>state}),loadConfig=()=>{},loadMemories=()=>{};`,
  "../lib/auth": "export const loadToken=()=>globalThis.accountHistory.token,getMobileTokenEpoch=()=>0;",
  "../lib/filePreview": "export const formatMobileByteSize=()=>'';",
  "../lib/mobileProjectBotClient": "export const useMobileProjectBots=f=>f({});",
  "../lib/store": "export const useLive=f=>f({link:'online'}),useSettings=f=>f({server:'https://offline.invalid',deviceId:'test'});",
  "../lib/teaHouse": "export const useTeaHouse=Object.assign(f=>f({rooms:[],unreadByRoom:{}}),{getState:()=>({setActiveRoom:()=>{}})});",
  "../lib/teaHouseHelpers": "export const resolveTeaProfileAvatarOption=()=>({}),isMobileAssistantConsultMessage=()=>false;",
  "./mobilePhoneTeamSession": `export const useMobilePhoneTeam=({seat})=>({self:seat,scope:seat.id+seat.generationUid,
    unread:seat.id==='bot'?1:0, unreadById:{bot:1},rooms:[],visit:()=>{}})`,
  "./mobilePhoneTeamThread": "export const MobileTeamThread=()=>null;",
  "./MobileLivingCompanion": "export const MobileLivingCompanion=()=>null,resolveMobileCompanionStaticPoster=()=>null;",
  "./MobilePhoneJournalTab": "export const MobilePhoneJournalTab=()=>null;",
  "./MobilePhonePartnerTab": "export const MobilePhonePartnerTab=()=>null;",
  "./MobilePhoneSkinShowcase": "export const MobilePhoneSkinShowcase=()=>null,MobilePhoneWallpaperBackdrop=()=>null;",
  "./MobileAssistantMediaAttachments": "export const MobileAssistantMediaAttachments=()=>null;",
  "./MobileOnboardingPhoneCard": "export const MobileSinglePhoneEntryButton=()=>null;",
  "./PocketKeyboardAvoidingView": "export const PocketKeyboardAvoidingView='view';",
} });
const { MobileAssistantPhoneSheet } = await import("../src/components/MobileAssistantPhoneSheet.tsx");
const { mobilePhoneSocialMailbox } = await import("../src/lib/mobilePhoneTeam.ts");
const { boundAccount } = await import("../src/lib/mobilePhoneCommunication.ts");
const { mapSocialPhoneThreadsToMobileExternal } = await import("../src/lib/mobilePhoneSources.ts");

const seat = { id: "bot", authorized: true, generationUid: "generation-a" };
const account: SocialPhoneAccount = {
  id: "bind", bindingId: "bind", connectorId: "conn", channel: "feishu", channelLabel: "飞书",
  assistantId: seat.id, botName: "同名", liveState: "connected", enabled: true, ownerPaired: true, updatedAt: 10,
};
const thread: SocialPhoneThread = {
  ...account, id: "thread", bindingId: "bind", roomId: "group", chatType: "group", avatarInitial: "群",
  title: "同名", senderSummary: "组员", snippet: "仅供专项阅读", unreadCount: 1, status: "taken_over",
  takenOver: true, lastMessageAt: 11, messages: [{
    id: "msg", threadId: "thread", roomId: "group", bindingId: "bind", channel: "feishu", assistantId: seat.id,
    text: "仅供专项阅读", senderKind: "external", senderName: "组员", createdAt: 11,
  }],
};
const mailbox = (accounts: SocialPhoneAccount[]) => mobilePhoneSocialMailbox(seat, true, [thread], accounts);

test("an exact specialist binding retains its own history through a pause, expiry, failure and recovery", () => {
  for (const liveState of ["connected", "reconnecting", "paused", "expired", "failed", "connected"] as const) {
    const remoteAccounts = [{ ...account, liveState, enabled: liveState !== "paused" }];
    const result = mailbox(remoteAccounts);
    const visible = mapSocialPhoneThreadsToMobileExternal(result.remoteSocialThreads, seat.id);
    assert.deepEqual(visible.map(t => [t.id, t.messages[0]?.text]), [["thread", "仅供专项阅读"]], liveState);
    if (["expired", "failed", "paused"].includes(liveState)) {
      assert.equal(boundAccount({ assistantId: seat.id, remoteAccounts }, thread), undefined, "no new live authority");
    }
  }
});

test("inactive accounts never bypass the owner, generation, pairing, channel and exact binding checks", () => {
  const paused = { ...account, enabled: false, liveState: "paused" as const };
  const fresh = { ...paused, id: "new", bindingId: "new" };
  for (const accounts of [[], [fresh], [paused, fresh], [paused, paused],
    [{ ...paused, ownerPaired: false }], [{ ...paused, connectorId: "different" }],
    [{ ...paused, assistantId: "main" }], [{ ...paused, channel: "qq" as const }],
    [{ ...paused, liveState: "needs_pairing" as const }], [{ ...paused, liveState: "needs_credentials" as const }]]) {
    assert.deepEqual(mailbox(accounts).remoteSocialThreads, []);
  }
  for (const invalid of [{ ...seat, generationUid: "" }, { ...seat, authorized: false }]) {
    assert.deepEqual(mobilePhoneSocialMailbox(invalid, true, [thread], [paused]).remoteSocialThreads, []);
  }
  assert.deepEqual(mobilePhoneSocialMailbox(seat, false, [thread], [paused]).remoteSocialThreads, []);
});

test("real phone sheet: foreground refresh, per-seat badges, paused archive, exact page receipts and revocation", async () => {
  let liveState: SocialPhoneAccount["liveState"] = "paused";
  const live = { ...thread, beforeMessageId: "msg", unreadCount: 2 };
  const archived = { ...thread, messages: [{ ...thread.messages[0]!, id: "older", text: "较早的专项记录" }] };
  const calls: { path: string; body?: {visibleMessageIds?: string[]} }[] = [];
  const fetchImpl: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://offline.invalid");
    const path = url.pathname;
    const body = options?.body ? JSON.parse(String(options.body)) : undefined;
    calls.push({ path, body });
    if (path.endsWith("/state")) return Response.json({
      ok: true, threads: [live], accounts: [{ ...account, liveState, enabled: liveState !== "paused" }],
      assistants: [{ id: "main", kind: "main", name: "同名" }, { ...seat, kind: "project", name: "同名" }],
    });
    if (path.endsWith("/history")) {
      assert.equal(url.searchParams.get("generationUid"), seat.generationUid);
      assert.equal(url.searchParams.get("before"), "msg");
      return Response.json({ ok: true, thread: archived });
    }
    if (path.endsWith("/read")) return Response.json({ ok: true, thread: live });
    throw new Error("unexpected operation");
  };
  const props = { visible: true, palette: { dark: false }, assistantName: "同名", onDismiss() {}, fetchImpl };
  let tree: RenderedNode[] = [];
  const render = () => {
    tree = host.render(MobileAssistantPhoneSheet as unknown as (p: Record<string, unknown>) => unknown, props);
    host.flushEffects();
  };
  const flush = async () => { await new Promise<void>(r => setImmediate(r)); render(); };
  const find = (id: string) => findNodes(tree, n => n.props.testID === id);
  const tap = (id: string) => {
    assert.equal(find(id).length, 1, id);
    (find(id)[0]!.props.onPress as () => void)();
    render();
  };
  const foreground = async () => { for (const fn of listeners) fn(); await flush(); await flush(); };
  const actions = () => calls.filter(c => c.body);
  try {
    render(); await flush();
    assert.match(collectText(find("phone-assistant-seat-bot")), /3/, "one internal and two external");
    tap("phone-assistant-seat-bot"); await flush();
    tap("phone-thread-row-thread"); await flush();
    for (const phase of ["paused", "expired", "failed", "reconnecting"] as const) {
      liveState = phase; await foreground();
      assert.match(collectText(tree), /仅供专项阅读/);
      assert.equal(find("phone-thread-readonly-banner").length, 1);
      assert.equal(find("phone-thread-send-btn").length, 0);
      assert.equal(find("phone-thread-release-takeover-btn").length, 0);
    }
    tap("phone-older-messages"); await flush();
    assert.match(collectText(tree), /较早的专项记录/);
    assert.deepEqual(actions(), []);
    tap("phone-live-messages");
    liveState = "connected"; await foreground();
    assert.equal(find("phone-thread-send-btn").length, 1);
    tap("phone-older-messages"); await flush(); await flush();
    assert.equal(find("phone-thread-send-btn").length, 0);
    assert.deepEqual(actions().at(-1)?.body, { visibleMessageIds: ["older"] });
    tap("phone-live-messages"); await flush();
    assert.deepEqual(actions().at(-1)?.body, { visibleMessageIds: ["msg"] });
    const gate = Promise.withResolvers<string>();
    fixture.token = gate.promise;
    (find("phone-thread-input")[0]!.props.onChangeText as (s: string) => void)("代发草稿");
    render();
    tap("phone-thread-send-btn");
    fixture.token = Promise.resolve("fixture");
    liveState = "paused"; await foreground();
    gate.resolve("fixture"); await flush();
    assert.equal(calls.some(c => c.path.endsWith("/reply") || c.path.endsWith("/takeover")), false);
    assert.equal(find("phone-thread-send-btn").length, 0);
  } finally { host.reset(); }
});
