import assert from "node:assert/strict";
import registerCase from "node:test";
import type { Palette } from "../src/theme/tokens";
import type { BotRoomRecord } from "../src/lib/mobileBotCollaborationClient";
import {
  createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  createVirtualZustandSource, findNodes, installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const pairing = { server: "https://relay.invalid", deviceId: "one", token: Promise.resolve("synthetic") };
Object.assign(globalThis, { roomDraftHost: host, roomDraftPair: pairing });
installMobileTsxHooks({
  namespace: "team-room-drafts",
  stubs: {
    react: createVirtualReactHostSource("roomDraftHost"), "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": "export const Platform={OS:'android',select:m=>m.android??m.default},StyleSheet={hairlineWidth:1,create:o=>o},AccessibilityInfo={isReduceMotionEnabled:async()=>false,addEventListener:()=>({remove(){}})},AppState={currentState:'active',addEventListener:()=>({remove(){}})},Dimensions={get:()=>({width:390,height:844}),addEventListener:()=>({remove(){}})},Keyboard={addListener:()=>({remove(){}}),dismiss:()=>{}},ActivityIndicator='busy',ScrollView='scroll',View='view',TextInput='input',Pressable='button';",
    "react-native-reanimated": "export default {}; export const Easing={bezier:()=>t=>t};",
    "react-native-paper": "export const Text='text';",
    "@expo/vector-icons": "export const MaterialCommunityIcons='icon';",
    "../../lib/routerReadiness": "export const mobileRouter={};",
    "../../lib/mobileChatRecoveryAndDate": `
      export const buildMobileModelSwitchChoices=()=>[],canSafelyPrefillMobileRoomDraft=()=>false,classifyMobileReplyOutcome=()=>({kind:"ok"}),
        findRetrySourceForBotRoomMessage=()=>null,projectAscendingWithDateDividers=rows=>rows.map(item=>({kind:"item",item})),recordMobileRoomDraftText=()=>{},
        retryMobileBotRoomMessage=()=>{},switchModelAndRetryBotRoomMessage=()=>{};`,
    "../../lib/assistantConfig": "export const useAssistantConfig=fn=>fn({config:null}),loadConfig=async()=>{};",
    "../../theme/tokens": "export const fonts={},radius={},space={};",
    "../MobileChatRecoveryElements": "export const MobileDateDivider='date',MobileFailedReplyCard='failure',MobileSwitchModelRetrySheet='switch';",
    "./auth": "export const loadToken=()=>globalThis.roomDraftPair.token;",
    "../../lib/store": "export const useSettings={getState:()=>globalThis.roomDraftPair};",
    "./store": "export const useSettings={getState:()=>globalThis.roomDraftPair},useLive={getState:()=>({link:'online',agents:{},devices:{}}),subscribe:()=>()=>{}},allAgents=()=>[];",
    "./mock": "export const isMockServer=()=>false;",
    "./assistant": "export const useAssistant={getState:()=>({items:[]})};",
    "./format": "export const agentSpace=()=>'',agentTitle=()=>'';",
  },
});
const client = await import("../src/lib/mobileBotCollaborationClient.ts");
const { useMobileProjectBots, normalizeMobileOverviewSnapshot } = await import("../src/lib/mobileProjectBotClient.ts");
const { ExperimentalActiveRoomView } = await import("../src/components/experimental/ExperimentalActiveRoomView.tsx");
const { MobilePhoneTeamRoomCreator } = await import("../src/components/experimental/mobilePhoneTeamRoomCreator.tsx");
const store = client.useMobileBotCollaboration;
function room(roomId: string, kind: "direct" | "group", botId = "peer-" + roomId): BotRoomRecord {
  return { roomId, kind, name: "同名会话", directBotId: kind === "direct" ? botId : undefined,
    memberBotIds: [botId], leadBotId: botId, replyMode: "lead", sequence: 0, createdAt: 18 };
}
let calls: { path: string; text: string }[] = [];
const errors: string[] = [];
const drain = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const original = globalThis.fetch;
function setup() {
  host.reset();
  store.getState().reset();
  useMobileProjectBots.setState({ overview: null });
  pairing.server = "https://relay.invalid";
  pairing.deviceId = "one";
  pairing.token = Promise.resolve("synthetic");
  calls = []; errors.length = 0;
  globalThis.fetch = async (url, init) => {
    calls.push({ path: String(url), text: JSON.parse(String(init?.body)).text });
    return new Response("{}", { status: 503 });
  };
}
function test(name: string, run: () => void | Promise<void>) {
  registerCase(name, async () => {
    setup();
    try { await run(); }
    finally { globalThis.fetch = original; host.reset(); }
  });
}
function render() {
  const activeRoom = store.getState().rooms.find(r => r.roomId === store.getState().activeRoomId)!;
  const tree = host.render(ExperimentalActiveRoomView, {
    activeRoom, focused: true, palette: {} as Palette, assistantName: "主助理", scale: 1, padLeft: 0,
    composerBottomMargin: 0, maxComposerInputHeight: 120, onError: (message: string) => errors.push(message),
  });
  const find = (id: string) => findNodes(tree, n => n.props.testID === id)[0]?.props;
  return {
    steps: findNodes(tree, n => String(n.props.testID).startsWith("experimental-room-step-")).map(n => n.props.testID),
    pick: (id: string) => find("experimental-room-mention-" + id) as { onPress: () => void; accessibilityLabel: string } | undefined,
    remove: find("experimental-room-delete") as { onPress: () => void; disabled: boolean },
    cancel: find("experimental-room-cancel-delete") as { onPress: () => void } | undefined,
    confirm: find("experimental-room-confirm-delete") as { onPress: () => void } | undefined,
    input: find("experimental-room-input") as { value: string; editable: boolean; onChangeText: (next: string) => void },
    send: find("experimental-room-send-btn") as { disabled: boolean; onPress: () => void },
  };
}
function open(target: BotRoomRecord) { store.getState().setActiveRoomId(target.roomId); return render(); }

function roster(beta: string | null, gamma = "小蓝") {
  const names = { alpha: "主持人", beta, gamma, extra: "未入群" };
  const projects = Object.entries(names).filter(([, name]) => !!name)
    .map(([projectId, name]) => ({ bot: { projectId, name, repoPath: "/workspace/" + projectId } }));
  useMobileProjectBots.setState({ overview: normalizeMobileOverviewSnapshot({ projects }) });
}
const group = { ...room("team", "group", "alpha"), memberBotIds: ["alpha", "beta", "gamma"] };
for (const kind of ["group", "direct"] as const) {
  test("native " + kind + " removal freezes the target, confirms once and never clears the other room", async () => {
    const a = room("left", kind), b = room("right", kind);
    store.setState({ rooms: [a, b] });
    const deletes: string[] = [];
    const wait = Promise.withResolvers<Response>();
    globalThis.fetch = async (url, init) => {
      assert.equal(init?.method, "DELETE");
      deletes.push(new URL(String(url)).pathname);
      return wait.promise;
    };
    open(a).input.onChangeText("甲稿");
    render().remove.onPress();
    assert.ok(render().confirm);
    render().cancel!.onPress();
    assert.equal(render().confirm, undefined);
    render().remove.onPress();
    const stale = render().confirm!;
    open(b).input.onChangeText("乙稿");
    stale.onPress(); await drain();
    assert.deepEqual(deletes, []);
    open(a).remove.onPress();
    const token = Promise.withResolvers<string>(); pairing.token = token.promise;
    render().confirm!.onPress(); open(b); token.resolve("synthetic"); await drain();
    assert.deepEqual(deletes, []);
    open(a).remove.onPress();
    const frozen = render().confirm!;
    store.setState({ rooms: [{ ...a, name: "已改名" }, b] });
    frozen.onPress(); await drain();
    assert.deepEqual(deletes, []);
    render().remove.onPress();
    const valid = render().confirm!;
    valid.onPress(); valid.onPress(); await drain();
    assert.deepEqual(deletes, ["/v1/assistant/bot-rooms/left"]);
    assert.equal(render().input.editable, false);
    store.getState().setActiveRoomId(null);
    host.reset();
    const reopened = open(a);
    assert.equal(reopened.remove.disabled, true);
    assert.equal(reopened.input.editable, false);
    reopened.input.onChangeText("不能写进已确认的删除");
    reopened.remove.onPress();
    assert.equal(render().confirm, undefined);
    assert.equal(render().input.value, "甲稿");
    const duplicated = client.deleteMobileBotRoom(a.roomId);
    await drain();
    assert.equal(deletes.length, 1);
    open(b);
    wait.resolve(new Response(JSON.stringify({ ok: true, deleted: true })));
    await duplicated; await drain();
    assert.equal(store.getState().activeRoomId, b.roomId);
    assert.equal(render().input.value, "乙稿");
    assert.deepEqual(store.getState().rooms.map(r => r.roomId), [b.roomId]);
    assert.deepEqual(Object.values(store.getState().roomDrafts).map(d => d.text), ["乙稿"]);
    assert.deepEqual(errors, []);
  });
}
test("native room chips pin unique member ids; no DM or non-member controls; no downgrade or wrong receipt", async () => {
  const dm = room("dm", "direct", "beta");
  store.setState({ rooms: [group, dm] });
  roster("小青", "小青");
  assert.equal(open(dm).pick("beta"), undefined);
  assert.equal(open(group).pick("extra"), undefined);
  const tag = render().pick("beta")!;
  assert.match(tag.accessibilityLabel, /小青.*beta/);
  tag.onPress();
  render().input.onChangeText(render().input.value + "请整理摘要");
  const draft = render().input.value;
  assert.equal(draft, "@{beta} 请整理摘要");
  roster("新青", "小青");
  const posts: { path: string; memberIds: string[]; requestId: string }[] = [];
  globalThis.fetch = async (url, init) => {
    const payload = JSON.parse(String(init?.body));
    posts.push({ path: new URL(String(url)).pathname, ...payload });
    if (posts.length === 1) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({ message: {
      role: "user", roomId: "team", messageId: "m", text: payload.text, createdAt: 20, sequence: 1,
      mentions: posts.length === 2 ? ["gamma"] : ["beta"],
    } }));
  };
  for (const expected of [/不支持/, /尚未确认/]) {
    render().send.onPress(); await drain();
    assert.equal(render().input.value, draft);
    assert.match(errors.at(-1)!, expected);
    assert.deepEqual(store.getState().messagesByRoom.team, []);
  }
  render().send.onPress(); await drain();
  assert.equal(render().input.value, "");
  assert.equal(posts.length, 3);
  assert.ok(posts[0]!.requestId && posts.every(p => p.requestId === posts[0]!.requestId));
  for (const post of posts) {
    assert.equal(post.path, "/v1/assistant/bot-rooms/team/member-messages");
    assert.deepEqual(post.memberIds, ["beta"]);
  }
});
test("native stale or ambiguous member selection keeps text without a lead fallback", async () => {
  store.setState({ rooms: [group] });
  roster("Tester", "tester");
  open(group);
  for (const text of ["@Tester 请核对", "@{beta} @{beta}", "@{Beta}", "@{beta", "@{extra}"]) {
    render().input.onChangeText(text);
    render().send.onPress(); await drain();
    assert.equal(render().input.value, text);
    assert.match(errors.at(-1)!, /点名成员/);
  }
  render().input.onChangeText("@{beta} 确认");
  const wait = Promise.withResolvers<string>();
  pairing.token = wait.promise;
  render().send.onPress();
  roster(null, "Tester");
  wait.resolve("synthetic"); await drain();
  assert.equal(render().input.value, "@{beta} 确认");
  store.setState({ rooms: [{ ...group, memberBotIds: ["alpha", "gamma"] }] });
  assert.equal(render().input.value, "@{beta} 确认");
  render().send.onPress(); await drain();
  assert.equal(render().input.value, "@{beta} 确认");
  assert.deepEqual(calls, []);
});

for (const [first, second] of [["direct", "direct"], ["direct", "group"], ["group", "group"]] as const) {
  test("room drafts stay with their target: " + first + " → " + second + " → back", async () => {
    const a = room("one", first), b = room("two", second);
    store.setState({ rooms: [a, b] });
    open(a).input.onChangeText("只给甲");
    const stale = render();
    assert.equal(stale.input.value, "只给甲");
    const next = open(b);
    assert.equal(next.input.value, "");
    assert.equal(next.send.disabled, true);
    next.input.onChangeText("只给乙");
    stale.send.onPress();
    await drain();
    assert.deepEqual(calls, []);
    assert.equal(open(a).input.value, "只给甲");
    assert.equal(open(b).input.value, "只给乙");
    render().send.onPress();
    await drain();
    assert.deepEqual(calls, [{ path: "https://relay.invalid/v1/assistant/bot-rooms/two/messages", text: "只给乙" }]);
    assert.equal(render().input.value, "只给乙", "failed send retains only its own draft");
    assert.equal(open(a).input.value, "只给甲");
  });
}
test("device, server, session reset, same-id new assistant and replacement room cannot inherit drafts", () => {
  const a = room("one", "direct");
  store.setState({ rooms: [a] });
  open(a).input.onChangeText("原配对");
  pairing.deviceId = "two";
  assert.equal(render().input.value, "");
  render().input.onChangeText("第二台");
  pairing.server = "https://second.invalid";
  assert.equal(render().input.value, "");
  render().input.onChangeText("同名旧助理");
  store.setState({ rooms: [room("one", "direct", "new-peer")] });
  assert.equal(render().input.value, "");
  render().input.onChangeText("旧房间");
  store.setState({ rooms: [{ ...room("one", "direct", "new-peer"), createdAt: 19 }] });
  assert.equal(render().input.value, "");
  render().input.onChangeText("旧会话");
  store.getState().reset();
  store.setState({ rooms: [{ ...room("one", "direct", "new-peer"), createdAt: 19 }] });
  assert.equal(open(a).input.value, "");
});
test("navigation ABA and re-pairing while loading authorization cannot send a stale draft", async () => {
  const a = room("one", "direct"), b = room("two", "group");
  store.setState({ rooms: [a, b] });
  open(a).input.onChangeText("甲");
  for (const action of ["navigate", "device", "server"]) {
    const token = Promise.withResolvers<string>();
    pairing.token = token.promise;
    render().input.onChangeText(action);
    render().send.onPress();
    if (action === "navigate") { open(b); open(a); }
    else if (action === "device") pairing.deviceId = "three";
    else pairing.server = "https://third.invalid";
    token.resolve("synthetic");
    await drain();
    assert.deepEqual(calls, []);
  }
});
for (const ok of [false, true]) {
  test("a late " + (ok ? "receipt" : "failure") + " cannot overwrite a different room or newer text", async () => {
    const a = room("one", "direct"), b = room("two", "direct", a.directBotId);
    store.setState({ rooms: [a, b] });
    const delayed = Promise.withResolvers<Response>();
    globalThis.fetch = async () => delayed.promise;
    open(a).input.onChangeText("发送中");
    render().send.onPress();
    await drain();
    open(b).input.onChangeText("另一个话题");
    open(a).input.onChangeText("新草稿");
    open(b);
    delayed.resolve(new Response(JSON.stringify({ message: { roomId: a.roomId, messageId: "m", role: "user", text: "发送中", sequence: 1, createdAt: 20 } }), { status: ok ? 200 : 500 }));
    await drain();
    assert.equal(render().input.value, "另一个话题");
    assert.equal(open(a).input.value, "新草稿");
    assert.deepEqual(errors, [], "don't flash a different room's failure");
  });
}
test("successful receipt consumes its original draft even after returning from a second room", async () => {
  const a = room("one", "group"), b = room("two", "group");
  store.setState({ rooms: [a, b] });
  const delayed = Promise.withResolvers<Response>();
  globalThis.fetch = async () => delayed.promise;
  open(a).input.onChangeText("第一封");
  render().send.onPress();
  await drain();
  open(b).input.onChangeText("第二封");
  delayed.resolve(new Response(JSON.stringify({ message: {
    roomId: a.roomId, role: "user", text: "第一封", messageId: "m", createdAt: 20, sequence: 1,
  } })));
  await drain();
  assert.equal(render().input.value, "第二封");
  assert.equal(open(a).input.value, "");
});
test("project progress label requires a relay-confirmed step on a successful bot reply", () => {
  const a = room("one", "direct");
  const messages = [
    {}, { step: undefined }, { step: "invented" }, { role: "user" }, { role: "system" },
    { role: undefined }, { runStatus: "failed" }, { failureCode: "timeout" }, { runStatus: undefined },
  ].map((override, i) => client.normalizeBotRoomMessage({
    messageId: String(i), role: "bot", text: "我已查阅项目进度", step: "read_project_progress",
    runStatus: "answered", createdAt: 20, ...override,
  }, "one")!);
  store.setState({ rooms: [a], messagesByRoom: { one: messages } });
  assert.deepEqual(open(a).steps, ["experimental-room-step-0"]);
});
for (const finishB of ["pending", "first success", "first failure"]) {
  test("in-flight A/B/A cannot resend A when B is " + finishB, async () => {
    const a = room("A", "group"), b = room("B", "direct");
    store.setState({ rooms: [a, b] });
    const posts: { id: string; finish: (ok: boolean) => void }[] = [];
    globalThis.fetch = async (url, init) => {
      const { text, requestId } = JSON.parse(String(init?.body));
      const roomId = new URL(String(url)).pathname.split("/").at(-2);
      const result = Promise.withResolvers<Response>();
      posts.push({ id: requestId, finish: ok => result.resolve(new Response(JSON.stringify({
        message: { role: "user", messageId: "m" + roomId, text, roomId, sequence: 1, createdAt: 20 },
      }), { status: ok ? 200 : 503 })) });
      return result.promise;
    };
    open(a).input.onChangeText("甲");
    render().send.onPress();
    await drain();
    open(b).input.onChangeText("乙");
    render().send.onPress();
    await drain();
    assert.equal(posts.length, 2);
    if (finishB !== "pending") { posts[1]!.finish(finishB === "first success"); await drain(); }
    open(a).send?.onPress();
    await drain();
    assert.equal(posts.length, 2);
    assert.ok(posts[0]!.id && posts[1]!.id && posts[0]!.id !== posts[1]!.id);
    posts[0]!.finish(false);
    await drain();
    assert.equal(render().input.value, "甲");
    render().send.onPress();
    await drain();
    assert.equal(posts[2]!.id, posts[0]!.id, "retry the same draft with a stable request id");
    posts[2]!.finish(false);
    await drain();
    render().input.onChangeText("新甲");
    render().send.onPress();
    await drain();
    assert.notEqual(posts[3]!.id, posts[0]!.id);
    posts[3]!.finish(true);
    posts[1]!.finish(true);
    await drain();
    assert.equal(render().input.value, "");
  });
}
test("a syntactically successful response without this user's receipt cannot discard the draft", async () => {
  const a = room("one", "direct");
  store.setState({ rooms: [a] });
  globalThis.fetch = async () => new Response("{}");
  open(a).input.onChangeText("待确认");
  render().send.onPress();
  await drain();
  assert.equal(render().input.value, "待确认");
  assert.equal(store.getState().messagesByRoom[a.roomId]?.length, 0);
});

for (const kind of ["group", "direct"] as const) {
  test("native " + kind + " verifies a dropped delete once and never treats a truncated list as proof", async () => {
    const a = room("to-delete", kind);
    store.setState({ rooms: [a] });
    open(a).input.onChangeText("原稿");
    const log: string[] = [];
    let confirmed = false;
    globalThis.fetch = async (u, init) => {
      const url = new URL(String(u));
      log.push(init?.method + " " + url.pathname + url.search);
      if (init?.method === "DELETE") throw new Error("lost");
      return new Response(JSON.stringify(confirmed ? { ok: true, deleted: true, roomId: a.roomId } : { rooms: [], hasMore: true }));
    };
    await assert.rejects(client.deleteMobileBotRoom(a.roomId), /未确认删除/);
    assert.equal(render().input.value, "原稿");
    confirmed = true;
    await client.deleteMobileBotRoom(a.roomId);
    assert.equal(store.getState().rooms.length, 0);
    assert.deepEqual(store.getState().roomDrafts, {});
    const pair = ["DELETE /v1/assistant/bot-rooms/to-delete", "GET /v1/assistant/bot-rooms?verifyDeleted=to-delete"];
    assert.deepEqual(log, [...pair, ...pair]);
  });
}

test("native mentions-only refuses an unaddressed post; long text never falls back to a clipping relay", async () => {
  roster("小青");
  const a = { ...group, replyMode: "mentions" as const };
  store.setState({ rooms: [a] });
  open(a).input.onChangeText("等待选人");
  render().send.onPress(); await drain();
  assert.equal(render().input.value, "等待选人");
  assert.match(errors.at(-1)!, /点名/);
  const over = "@{beta} " + "文".repeat(8001);
  render().input.onChangeText(over);
  render().send.onPress(); await drain();
  assert.equal(render().input.value, over);
  assert.match(errors.at(-1)!, /8000/);
  assert.deepEqual(calls, []);
  const text = "@{beta} " + "文".repeat(3991) + "🧪等我确认";
  globalThis.fetch = async (url, init) => {
    calls.push({ path: new URL(String(url)).pathname, text: JSON.parse(String(init?.body)).text });
    return new Response("{}", { status: 404 });
  };
  render().input.onChangeText(text);
  render().send.onPress(); await drain();
  assert.equal(render().input.value, text);
  assert.deepEqual(calls, [{ path: "/v1/assistant/bot-rooms/team/complete-messages", text }]);
  assert.match(errors.at(-1)!, /不支持完整发送/);
});

test("native room creation requires explicit members and a lead; the fourth member is selectable", async () => {
  roster("小青");
  const bots = useMobileProjectBots.getState().overview!.projects.map(e => e.bot);
  let dismissed = 0;
  const form = () => {
    const tree = host.render(MobilePhoneTeamRoomCreator, {
      bots, palette: {} as Palette, modes: [{ value: "lead" as const, label: "主理人回复" }],
      onDismiss: () => dismissed++, onCancel: () => {}, onError: (error: string) => errors.push(error),
    });
    const field = (id: string) => findNodes(tree, n => n.props.testID === "experimental-create-" + id)[0]?.props;
    return {
      name: field("room-name") as { onChangeText: (s: string) => void },
      pick: (id: string) => (field("member-" + id) as { onPress: () => void }).onPress(),
      lead: (id: string) => (field("lead-" + id) as { onPress: () => void }).onPress(),
      submit: field("room-submit") as { disabled: boolean; onPress: () => void },
    };
  };
  form().name.onChangeText("讨论");
  assert.ok(form().submit.disabled);
  form().pick("beta");
  form().pick("extra");
  assert.ok(form().submit.disabled);
  form().lead("extra");
  assert.equal(form().submit.disabled, false);
  form().pick("extra");
  assert.ok(form().submit.disabled);
  form().pick("extra"); form().lead("extra");
  const requests: unknown[] = [];
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return new Response(JSON.stringify({ room: { ...room("new", "group"), ...body } }), { status: 201 });
  };
  const submit = form().submit;
  submit.onPress(); submit.onPress();
  await drain();
  assert.deepEqual(requests, [{ name: "讨论", memberBotIds: ["beta", "extra"], leadBotId: "extra", replyMode: "lead" }]);
  assert.equal(dismissed, 1);
  assert.deepEqual(errors, []);
});
