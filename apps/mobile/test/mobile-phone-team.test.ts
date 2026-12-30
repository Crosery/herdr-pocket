import assert from "node:assert/strict";
import test from "node:test";
import type {
  PhoneTeamContact, PhoneTeamCommand, PhoneTeamMessage, PhoneTeamOverview, PhoneTeamPage,
  PhoneTeamSummary, SocialPhoneAssistantIdentity,
} from "@herdr-pocket/protocol";
import type { MobileTeam } from "../src/components/mobilePhoneTeamSession";
import type { MobilePhoneSkinPalette } from "../src/lib/mobilePhoneSkins";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  createVirtualZustandSource, findNodes, installMobileTsxHooks, type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
let appState: (() => void) | undefined;
const app = {
  currentState: "active",
  addEventListener(_name: string, callback: () => void) {
    appState = callback;
    return { remove() { if (appState === callback) appState = undefined; } };
  },
};
const auth = { value: Promise.resolve("synthetic"), epoch: 0 };
Object.assign(globalThis, { mobileTeamHost: host, mobileTeamApp: app, mobileTeamAuth: auth });
const store = "export const useSettings={getState:()=>({server:'https://relay.invalid',deviceId:'paired'})},useLive={getState:()=>({link:'online',agents:{},devices:{}}),subscribe:()=>()=>{}},allAgents=()=>[];";
installMobileTsxHooks({
  namespace: "mobile-phone-team",
  stubs: {
    react: createVirtualReactHostSource("mobileTeamHost"), "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": "export const AppState=globalThis.mobileTeamApp,StyleSheet={create:o=>o},ScrollView='scroll',View='view',TextInput='input',Pressable='button';",
    "react-native-paper": "export const Text='text';", "@expo/vector-icons": "export const MaterialCommunityIcons='icon';",
    "../theme/tokens": "export const fonts={};",
    "./auth": "export const loadToken=()=>globalThis.mobileTeamAuth.value;",
    "../lib/auth": "export const loadToken=()=>globalThis.mobileTeamAuth.value, getMobileTokenEpoch=()=>globalThis.mobileTeamAuth.epoch;",
    "./store": store, "./mock": "export const isMockServer=()=>false;",
    "./assistant": "export const useAssistant={getState:()=>({items:[]})};",
    "./format": "export const agentSpace=()=>'',agentTitle=()=>'';",
  },
});
const { createElement } = await import("react");
const { PHONE_TEAM_PATH, PROJECT_BOT_API_PREFIX, PROJECT_BOT_OVERVIEW_PATH, UNBOUND_BOT_REPO } = await import("@herdr-pocket/protocol");
const lib = await import("../src/lib/mobilePhoneTeam.ts");
const { createMobilePhoneSpecialist } = await import("../src/lib/mobileProjectBotClient.ts");
const { MobileTeamPane, MobileTeamSeats } = await import("../src/components/mobilePhoneTeam.tsx");
const { useMobilePhoneTeam } = await import("../src/components/mobilePhoneTeamSession.ts");

const main = { id: "main", name: "小羊", enabled: true };
const alpha = { id: "alpha", generationUid: "first-alpha", name: "同名", enabled: true };
const beta = { id: "beta", generationUid: "first-beta", name: "同名", enabled: true };
const identity = (a: PhoneTeamContact): SocialPhoneAssistantIdentity => ({
  ...a, kind: a.id === "main" ? "main" : "project", roleLabel: "专项", accounts: [], connectedChannels: [],
});
const seats = lib.phoneSeats("机主", [], [main, alpha, beta].map(identity));
const room: PhoneTeamSummary = {
  roomId: "direct-alpha", kind: "dm", name: alpha.name, members: [main, alpha],
  updatedAt: 100, unread: 1, sequence: 1, preview: "已处理",
};
const first: PhoneTeamMessage = {
  id: "m1", sequence: 1, roomId: room.roomId, origin: "assistant", sender: alpha, text: "已处理", createdAt: 100,
};
const overview: PhoneTeamOverview = { self: { id: "main" }, contacts: [alpha, beta], rooms: [room], unreadById: { main: 1 } };
const page: PhoneTeamPage = { room, messages: [first] };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const server = "https://relay.invalid";
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test("authoritative generations, reused ids, duplicate names, unknown owners and stale pages are never guessed", () => {
  assert.equal(lib.mobileSeatName(alpha, seats), "同名 · alpha");
  const local = [{ bot: { projectId: "alpha", name: "旧", memorySummary: "旧记忆" } }];
  const next = lib.phoneSeats("main", local, [identity(main), identity({ ...alpha, generationUid: "next" })]);
  assert.equal(next[1]?.memorySummary, undefined);
  assert.equal(next[1]?.generationUid, "next");
  assert.equal(lib.phoneSeats("main", local, [])[1]?.authorized, false);
  assert.equal(lib.phoneSeats("main", [], [identity(main), identity({ ...alpha, generationUid: undefined })])[1]?.authorized, false);
  assert.equal(lib.phoneSeats("main", [], [identity(main), identity(main)])[0]?.authorized, false);
  assert.deepEqual(lib.phoneSeats("main", [], [identity(main), identity(alpha), identity(alpha)]).map(s => s.id), ["main"]);
  assert.throws(() => lib.validateMobileTeamPage({ ...alpha, generationUid: "next" }, page, room.roomId));
  assert.throws(() => lib.validateMobileTeamPage(main, page, "other"));
  assert.throws(() => lib.validateMobileTeamPage(main, page, { action: "direct", peer: beta }));
  assert.throws(() => lib.validateMobileTeamPage(main, page, { action: "takeover", roomId: room.roomId, text: "已处理", requestId: "test" }));
  assert.throws(() => lib.validateMobileTeamOverview(alpha, { ...overview, self: alpha, contacts: [beta] }));
  assert.throws(() => lib.validateMobileTeamOverview(main, { ...overview, rooms: [room, room] }));
  const entries = lib.withTeamRows([], [room, { ...room, roomId: "empty", sequence: 0 }, { ...room, roomId: "group", sequence: 0, kind: "group", updatedAt: 101 }]);
  assert.deepEqual(entries.map(r => r.id), ["team:group", "team:direct-alpha"]);
});

test("invalid, unconfirmed, specialist or revoked creation cannot reach the Relay", async () => {
  let posts = 0;
  const fetchImpl: typeof fetch = async () => { posts++; return json({}); };
  const request = { assistantId: "main", name: "资料", specialty: "查阅资料", projectId: "helper-doc", confirmed: true };
  for (const input of [{ ...request, confirmed: false }, { ...request, assistantId: "alpha" }, { ...request, projectId: "main" }, { ...request, specialty: "" }]) {
    await assert.rejects(createMobilePhoneSpecialist(input, { server, fetchImpl, current: () => true }));
  }
  await assert.rejects(createMobilePhoneSpecialist(request, { server, fetchImpl, current: () => false }));
  const ctx = { current: () => true, server, self: main, fetchImpl, getToken: async () => "" };
  await assert.rejects(lib.requestMobileTeam(ctx));
  await assert.rejects(lib.requestMobileTeam({ ...ctx, self: { id: "alpha" }, getToken: async () => "synthetic" }));
  assert.equal(posts, 0);
});

type Widget = {
  value?: string; disabled?: boolean; onPress: () => void; onChangeText: (value: string) => void;
  onLayout: (value: unknown) => void; onContentSizeChange: (w: number, h: number) => void;
  onScroll: (value: unknown) => void;
};
function handset() {
  host.reset();
  auth.epoch++;
  app.currentState = "active";
  auth.value = Promise.resolve("synthetic");
  const calls: { owner: string; path: string; action?: PhoneTeamCommand; room?: string | null }[] = [];
  const created: Record<string, string>[] = [];
  const state = { owner: "main", online: true, visible: true, ready: true, device: "paired", deny: false, failSend: false, resync: 0 };
  let snap: PhoneTeamPage = structuredClone(page);
  let team: MobileTeam;
  let tree: RenderedNode[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const request = new URL(String(url));
    assert.equal(request.origin, server);
    const path = request.pathname;
    const owner = request.searchParams.get("assistantId") ?? "";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (path === PROJECT_BOT_API_PREFIX && init?.method === "POST") {
      created.push(body);
      return json({ bot: body });
    }
    if (path === PROJECT_BOT_OVERVIEW_PATH) return json({ projects: [] });
    assert.equal(path, PHONE_TEAM_PATH);
    const action = body as PhoneTeamCommand | undefined;
    const target = request.searchParams.get("roomId");
    calls.push({ owner, path, action, room: target });
    if (state.deny) return json({}, 401);
    const self = owner === "main" ? main : alpha;
    if (owner !== "main") assert.equal(request.searchParams.get("generationUid"), alpha.generationUid);
    const unread = owner === "main" ? snap.room.unread : 0;
    if (!action && !target) return json({
      self, contacts: owner === "main" ? [alpha, beta] : [main], rooms: [{ ...snap.room, unread }], unreadById: { [owner]: unread },
    });
    if (action?.action === "group") return json({
      room: { ...room, name: action.name, kind: "group", roomId: "new-group", members: [main, alpha, beta], sequence: 0, unread: 0 },
      messages: [],
    });
    if (action?.action === "read") snap.room.unread = 0;
    if (action?.action === "takeover") {
      if (state.failSend) return json({}, 502);
      const sequence = ++snap.room.sequence;
      snap.messages.push({ ...first, id: "m" + sequence, sequence, sender: self, origin: "owner_takeover", text: action.text.trim() });
    }
    return json({ ...snap, room: { ...snap.room, unread: owner === "main" ? snap.room.unread : 0 } });
  };
  const props = () => ({
    team, seats, skin: {} as MobilePhoneSkinPalette,
    select: (id: string) => { state.owner = id; }, partners: () => {},
  });
  function Phone() {
    team = useMobilePhoneTeam({
      seat: seats.find(s => s.id === state.owner)!, ready: state.ready, online: state.online, server, visible: state.visible,
      deviceId: state.device, fetchImpl, resync: async () => { state.resync++; },
    });
    return team.route ? createElement(MobileTeamPane, { ...props(), key: team.scope })
      : createElement(MobileTeamSeats, props());
  }
  async function paint() {
    for (let i = 0; i < 3; i++) {
      tree = host.render(Phone);
      host.flushEffects();
      await flush();
    }
  }
  function get(id: string) {
    return findNodes(tree, n => n.props.testID === id)[0]?.props as Widget | undefined;
  }
  function find(id: string) {
    const el = get(id);
    assert.ok(el, id + " not found: " + collectText(tree));
    return el;
  }
  async function press(id: string) {
    const el = find(id);
    assert.equal(!!el.disabled, false, id + " disabled");
    el.onPress();
    await flush();
    await paint();
  }
  return { calls, created, state, paint, get, find, press, team: () => team, text: () => collectText(tree) };
}
const prefix = "mobile-phone-team-";
test("dismiss and reopen preserves failed drafts; retrying one does not consume a newer edit or cross a pairing epoch", async () => {
  const h = handset();
  const open = async () => {
    await h.paint();
    await h.press(prefix + "contacts");
    await h.press(prefix + "contact-alpha");
  };
  try {
    await open();
    h.find(prefix + "input").onChangeText("旧稿"); await h.paint();
    h.state.failSend = true;
    await h.press(prefix + "send");
    h.find(prefix + "input").onChangeText("新稿"); await h.paint();
    host.reset(); await open();
    assert.equal(h.find(prefix + "input").value, "新稿");
    assert.ok(h.text().includes("重试原稿"));
    h.state.failSend = false;
    await h.press(prefix + "retry");
    assert.equal(h.find(prefix + "input").value, "新稿");
    const sends = h.calls.filter(c => c.action?.action === "takeover");
    assert.equal(sends.length, 2);
    assert.deepEqual(sends[1]?.action, sends[0]?.action);
    const authorizing = Promise.withResolvers<string>();
    auth.value = authorizing.promise;
    h.find(prefix + "send").onPress();
    auth.epoch++;
    authorizing.resolve("replacement");
    await h.paint();
    assert.equal(h.calls.filter(c => c.action?.action === "takeover").length, 2);
    await open();
    assert.equal(h.find(prefix + "input").value, "");
    assert.equal(h.get(prefix + "retry"), undefined);
  } finally { host.reset(); }
});
test("only opening a detail loads a page; read cursor waits until the actual end, never while backgrounded", async () => {
  const h = handset();
  try {
    await h.paint();
    assert.equal(h.calls.length, 1);
    await h.press(prefix + "contacts");
    assert.ok(h.text().includes("同名 · alpha"));
    assert.equal(h.calls.length, 1);
    await h.press(prefix + "contact-alpha");
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.calls[1]?.action, { action: "direct", peer: { id: "alpha", generationUid: "first-alpha" } });
    assert.ok(h.get(prefix + "incoming-1"));
    assert.equal(h.team().messagesByRoom?.get(room.roomId)?.length, 1);
    const list = h.find(prefix + "messages");
    list.onLayout({ nativeEvent: { layout: { height: 150 } } });
    list.onContentSizeChange(300, 750);
    const at = (y: number) => ({ nativeEvent: { contentSize: { height: 750 }, layoutMeasurement: { height: 150 }, contentOffset: { y } } });
    list.onScroll(at(100)); await h.paint();
    assert.equal(h.calls.length, 2);
    app.currentState = "background"; appState?.(); await h.paint();
    h.find(prefix + "messages").onScroll(at(600)); await h.paint();
    assert.equal(h.calls.length, 2);
    app.currentState = "active"; appState?.(); await h.paint();
    h.find(prefix + "messages").onScroll(at(600)); await h.paint();
    assert.equal(h.team().unread, 0);
    assert.deepEqual(h.calls.filter(c => c.action?.action === "read").map(c => c.action), [{ action: "read", roomId: room.roomId, through: 1 }]);
    assert.equal(h.calls.filter(c => c.room).length, 0);
  } finally { host.reset(); }
});
test("takeover is attributed, failure is retryable, the other phone sees the opposite direction and never the main directory", async () => {
  const h = handset();
  try {
    await h.paint(); await h.press(prefix + "contacts"); await h.press(prefix + "contact-alpha");
    h.find(prefix + "input").onChangeText("机主消息"); await h.paint();
    h.state.failSend = true;
    await h.press(prefix + "send");
    assert.equal(h.find(prefix + "input").value, "机主消息");
    assert.equal(h.get(prefix + "outgoing-2"), undefined);
    h.state.failSend = false;
    await h.press(prefix + "send");
    assert.equal(h.find(prefix + "input").value, "");
    const attempts = h.calls.filter(c => c.action?.action === "takeover");
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0]?.action, attempts[1]?.action);
    assert.ok(h.get(prefix + "outgoing-2"));
    assert.ok(h.text().includes("机主代发"));
    h.find(prefix + "input").onChangeText("主助理草稿"); await h.paint();
    await h.press(prefix + "back"); await h.press(prefix + "switch-alpha");
    assert.equal(h.team().messagesByRoom, undefined);
    await h.press(prefix + "contacts");
    for (const id of [prefix + "create", prefix + "group", prefix + "contact-beta", "mobile-phone-partners"]) assert.equal(h.get(id), undefined);
    await h.press(prefix + "contact-main");
    assert.ok(h.get(prefix + "incoming-2"));
    assert.equal(h.find(prefix + "input").value, "");
    await h.press(prefix + "back"); await h.press(prefix + "switch-main");
    await h.press(prefix + "contacts"); await h.press(prefix + "contact-alpha");
    assert.equal(h.find(prefix + "input").value, "主助理草稿");
  } finally { host.reset(); }
});
test("creation requires two explicit taps, minimal project fields, no external binding or ChatUI payload", async () => {
  const h = handset();
  try {
    await h.paint(); await h.press(prefix + "contacts"); await h.press(prefix + "create");
    h.find(prefix + "name").onChangeText("同名"); h.find(prefix + "specialty").onChangeText("查阅资料"); await h.paint();
    assert.equal(h.find(prefix + "confirm").disabled, true);
    h.find(prefix + "name").onChangeText("资料员"); await h.paint();
    await h.press(prefix + "confirm");
    assert.equal(h.created.length, 0);
    await h.press(prefix + "confirm");
    assert.equal(h.created.length, 1);
    assert.deepEqual(h.created[0], { projectId: h.created[0]?.projectId, name: "资料员", specialty: "查阅资料", roleKind: "specialist", repoPath: UNBOUND_BOT_REPO });
    assert.equal(h.state.resync, 1);
    assert.ok(h.text().includes("已创建资料员"));
    assert.equal(h.calls.some(c => c.action), false);
  } finally { host.reset(); }
});
test("group membership comes only from explicit choices and carries exact generations", async () => {
  const h = handset();
  try {
    await h.paint(); await h.press(prefix + "contacts"); await h.press(prefix + "group");
    h.find(prefix + "name").onChangeText("内部工作组");
    await h.press(prefix + "contact-alpha"); assert.equal(h.find(prefix + "confirm").disabled, true);
    await h.press(prefix + "contact-beta"); await h.press(prefix + "confirm");
    const action = h.calls.at(-1)?.action;
    assert.equal(action?.action, "group");
    if (action?.action === "group") assert.deepEqual(action.members, [
      { id: "alpha", generationUid: "first-alpha" }, { id: "beta", generationUid: "first-beta" },
    ]);
    assert.ok(h.text().includes("内部工作组"));
  } finally { host.reset(); }
});
test("lost permission, changed device and A/B/A during authorization fence data, mutations and drafts", async () => {
  const h = handset();
  try {
    await h.paint();
    const gate = Promise.withResolvers<string>(); auth.value = gate.promise;
    const outgoing = h.team().exchange({ action: "direct", peer: alpha }).then(() => false, () => true);
    h.state.owner = "alpha"; await h.paint();
    h.state.owner = "main"; await h.paint();
    gate.resolve("synthetic"); await h.paint();
    assert.ok(await outgoing);
    assert.equal(h.calls.some(c => c.action), false);
    h.team().drafts.change("one", "旧草稿");
    h.state.device = "new"; await h.paint();
    assert.equal(h.team().drafts.read("one"), undefined);
    h.state.deny = true; h.team().retry(); await h.paint();
    assert.equal(h.team().data, undefined);
    assert.ok(h.team().error?.includes("重新配对"));
    h.state.deny = false; h.team().retry(); await h.paint();
    assert.ok(h.team().data);
    h.state.online = false; await h.paint();
    assert.equal(h.team().data, undefined);
    assert.equal(h.team().messagesByRoom, undefined);
    const calls = h.calls.length;
    h.state.ready = false; h.state.online = true; await h.paint();
    assert.equal(h.calls.length, calls);
  } finally { host.reset(); }
});

test("private task and group commands have a closed wire shape and cannot address an outside peer", async () => {
  const sent: unknown[] = [];
  const fetchImpl: typeof fetch = async (_, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return json(page);
  };
  const ctx = { server, current: () => true, getToken: async () => "synthetic", fetchImpl, self: main };
  const action = { action: "direct" as const, peer: { ...alpha, connectorId: "not-allowed" }, sender: alpha, text: "not-allowed" };
  await lib.requestMobileTeam(ctx, action);
  assert.deepEqual(sent, [{ action: "direct", peer: { id: "alpha", generationUid: "first-alpha" } }]);
  await assert.rejects(lib.requestMobileTeam({ ...ctx, self: beta }, action));
  await assert.rejects(lib.requestMobileTeam({ ...ctx, self: beta }, { action: "group", name: "not allowed", members: [alpha, main], requestId: "x" }));
  await assert.rejects(lib.requestMobileTeam(ctx, { action: "group", name: "not allowed", members: [alpha, alpha], requestId: "x" }));
  await assert.rejects(lib.requestMobileTeam(ctx, { action: "direct", peer: { id: "outside" } }));
  assert.equal(sent.length, 1);
});
test("draft locks survive a remount and only acknowledge the original revision", () => {
  const drafts = new lib.MobilePhoneTeamDrafts();
  drafts.change("a", "一次"); drafts.change("b", "二次");
  const a = drafts.begin("a")!, b = drafts.begin("b")!;
  assert.equal(drafts.begin("a"), undefined);
  drafts.finish("b", b, false);
  assert.equal(drafts.begin("a"), undefined);
  const retry = drafts.begin("b")!;
  assert.equal(retry.requestId, b.requestId);
  drafts.change("b", "");
  drafts.change("b", "二次");
  drafts.finish("b", b, true);
  assert.notEqual(drafts.read("b")?.requestId, retry.requestId);
  drafts.finish("a", a, true);
  assert.equal(drafts.read("a"), undefined);
  assert.equal(drafts.read("b")?.text, "二次");
});
test("leaving an open internal room during token lookup prevents a delayed send", async () => {
  const h = handset();
  try {
    await h.paint(); await h.press(prefix + "contacts"); await h.press(prefix + "contact-alpha");
    const gate = Promise.withResolvers<string>(); auth.value = gate.promise;
    h.find(prefix + "input").onChangeText("这条不应发送"); await h.paint();
    h.find(prefix + "send").onPress();
    await h.press(prefix + "back");
    gate.resolve("synthetic"); await h.paint();
    assert.equal(h.calls.filter(x => x.action?.action === "takeover").length, 0);
  } finally { host.reset(); }
});
test("only a current generation and a unique matching owned account can expose a specialist's external thread", () => {
  const account = {
    id: "acc", assistantId: alpha.id, bindingId: "bound", connectorId: "conn", channel: "feishu" as const, channelLabel: "飞书",
    botName: "专项账号", liveState: "connected" as const, ownerPaired: true, enabled: true, updatedAt: 10,
  };
  const message = {
    id: "m", threadId: "thread", assistantId: alpha.id, channel: "feishu" as const, roomId: "room", bindingId: "bound",
    senderName: "李", senderKind: "external" as const, text: "机密", createdAt: 10,
  };
  const thread = {
    ...account, id: "thread", roomId: "room", chatType: "group" as const, avatarInitial: "李", title: "项目", senderSummary: "李",
    snippet: "机密", unreadCount: 1, status: "unreplied" as const, takenOver: false, lastMessageAt: 10, messages: [message],
  };
  const owner = { ...alpha, authorized: true };
  const project = lib.mobilePhoneSocialMailbox;
  assert.deepEqual(project(owner, true, [thread], [account]).remoteSocialThreads, [thread]);
  assert.deepEqual(project(owner, true, [thread], []).remoteSocialThreads, []);
  assert.deepEqual(project(owner, true, [thread, thread], [account]).remoteSocialThreads, []);
  assert.deepEqual(project(owner, true, [thread], [account, account]).remoteSocialThreads, []);
  assert.deepEqual(project(owner, true, [thread], [{ ...account, assistantId: "main" }]).remoteSocialThreads, []);
  assert.deepEqual(project(owner, true, [thread], [{ ...account, ownerPaired: false }]).remoteSocialThreads, []);
  assert.deepEqual(project(owner, false, [thread], [account]).remoteAccounts, []);
  assert.deepEqual(project({ ...owner, generationUid: undefined }, true, [thread], [account]).remoteAccounts, []);
  for (const key of ["assistantId", "channel", "bindingId", "roomId", "threadId"]) {
    assert.deepEqual(project(owner, true, [{ ...thread, messages: [{ ...message, [key]: "other" }] }], [account]).remoteSocialThreads, []);
  }
});
