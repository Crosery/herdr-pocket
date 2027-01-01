import assert from "node:assert/strict";
import test from "node:test";
import type { HerdrDoc, PortalItem } from "@herdr-pocket/protocol";
import { beginGuidedDemo, DEMO_URL, GUIDED_DEMO_DEVICE_ID, isGuidedDemoDevice, mockApi } from "../src/lib/mock.ts";
import { currentPromptDeck, inspectAgentPrompt } from "../src/lib/agentPromptGuard.ts";
import { demoQuestion } from "../src/lib/onboarding.ts";
import { liveStore, settingsStore } from "../src/lib/store.ts";

function pair(guided: boolean) {
  const cancel = guided ? beginGuidedDemo() : undefined;
  try {
    const { device } = mockApi.pair("", "示例访客", "desktop");
    assert.equal(isGuidedDemoDevice(device.id), guided);
    settingsStore.set({ server: DEMO_URL, deviceId: device.id });
    mockApi.connect();
    assert.equal(liveStore.get().devices[device.id]?.name, device.name);
    return device;
  } finally {
    cancel?.();
  }
}

const agents = () => Object.values(liveStore.get().agents).flat();
const hosts = () => Object.values(liveStore.get().devices).filter(d => d.kind === "host");
async function getDoc(host: string): Promise<HerdrDoc> {
  return (await mockApi.call(host, "herdr.doc.get", {})).value;
}
function snapshot(host: string) {
  const results: PortalItem[][] = [];
  const off = mockApi.subscribe(host, "portal", {}, () => {}, state => results.push(state.result.items));
  off();
  assert.equal(results.length, 1);
  return results[0]!;
}

test("精简演示：首登与重连保持单会话，目录、布局与订阅一致且没有待接管浮窗", async () => {
  pair(true);
  assert.equal(settingsStore.get().deviceId, GUIDED_DEMO_DEVICE_ID);
  for (const reconnect of [false, true]) {
    if (reconnect) mockApi.connect();
    assert.equal(hosts().length, 1);
    const host = hosts()[0]!.id;
    assert.equal(agents().length, 1);
    const agent = agents()[0]!;
    assert.equal(demoQuestion(true, agents()), agent.key);
    assert.deepEqual((await mockApi.call(host, "agents.list", {})).agents, [agent]);
    const { spaces } = await getDoc(host);
    assert.equal(spaces.length, 1);
    assert.equal(spaces[0]!.tabs.length, 1);
    const { root } = spaces[0]!.tabs[0]!;
    assert.equal(root.type, "block");
    assert.equal(root.content?.terminal, agent.localId);
    assert.equal(liveStore.get().spaces[host]?.[0]?.terminals, 1);
    assert.deepEqual((await mockApi.call(host, "portal.list", {})).items, []);
    assert.deepEqual(snapshot(host), []);
    for (const method of ["browser.status", "portal.egoSpaces"] as const)
      assert.deepEqual((await mockApi.call(host, method, {})).spaces, []);
    assert.deepEqual((await mockApi.call(host, "host.quotas", {})).quotas, []);
    assert.ok(!mockApi.assistantState().items.some(item => item.role === "notice"));
  }
});

test("精简演示可主动答题、分屏和打开浏览器，不改写完整演示及其接管示例", async () => {
  pair(false);
  const host = agents().find(a => a.key === demoQuestion(true, agents()))!.deviceId;
  const original = await getDoc(host);
  const portals = snapshot(host);
  assert.ok(portals.some(p => p.aiBrowserOwnership === "agentHandoff"));
  assert.ok(original.spaces.some(space => space.tabs.some(tab => (tab.root.children?.length ?? 0) > 1)));
  assert.ok(agents().length > 1);
  const initialCount = agents().length;
  pair(true);
  const agent = agents()[0]!;
  const before = await mockApi.call(host, "session.events", { agent: agent.key });
  assert.ok(before.events.length);
  await mockApi.call(host, "terminal.keys", { agent: agent.key, keys: ["enter"] });
  assert.equal(demoQuestion(true, agents()), undefined);
  assert.ok((await mockApi.call(host, "session.events", { agent: agent.key })).events.length > before.events.length);
  const pane = (await getDoc(host)).spaces[0]!.tabs[0]!.root.id;
  await mockApi.call(host, "herdr.command", { command: "pane.split", args: { pane, direction: "down" } });
  assert.equal((await getDoc(host)).spaces[0]!.tabs[0]!.root.children?.length, 2);
  const created = await mockApi.call(host, "browser.act", { op: "open", actor: "user", explicitCreate: true });
  assert.deepEqual(snapshot(host).map(p => p.id), [created.portalId]);
  mockApi.connect();
  assert.equal(agents().length, 2);
  assert.equal(snapshot(host)[0]?.aiBrowserOwnership, "user");
  pair(false);
  assert.equal(agents().length, initialCount);
  assert.equal(demoQuestion(true, agents()), agent.key);
  assert.deepEqual(await getDoc(host), original);
  assert.deepEqual(snapshot(host), portals);
  pair(true);
  assert.equal(agents().length, 1);
  assert.equal(demoQuestion(true, agents()), agent.key);
  assert.deepEqual(snapshot(host), []);
});

test("取消仅撤回本次引导请求；普通配对和后来的请求互不污染", () => {
  const cancel = beginGuidedDemo();
  cancel();
  pair(false);
  const older = beginGuidedDemo();
  const newer = beginGuidedDemo();
  older();
  assert.equal(mockApi.pair("", "访客", "desktop").device.id, GUIDED_DEMO_DEVICE_ID);
  newer();
  pair(false);
  assert.ok(hosts().length > 1);
});

test("引导演示只有一处选择，两个写法各自返回可读草稿，终端与对话一致", async () => {
  pair(true);
  const choices = agents()[0]!.interaction!.choices!;
  const drafts = new Set<string>();
  for (const { key } of choices) {
    pair(true);
    const { deviceId, key: agent } = agents()[0]!;
    const { events } = await mockApi.call(deviceId, "session.events", { agent });
    assert.deepEqual(events.map((e: { kind: string }) => e.kind), ["user_message", "assistant_message"]);
    const active = agents()[0]!;
    const { prompt } = inspectAgentPrompt(active, events, active.sessionKey);
    assert.ok(prompt, "当前提问必须晚于用户消息");
    const terminal = await mockApi.call(deviceId, "terminal.read", { agent });
    const deck = currentPromptDeck(prompt, events, terminal.text.split("\n"), active.status);
    assert.equal(deck?.entries.length, choices.length);
    assert.equal(terminal.text.split(deck!.question).length, 2, "终端只能出现一次提问");
    await mockApi.call(deviceId, "terminal.keys", { agent, keys: [key] });
    const draft = (await mockApi.call(deviceId, "session.events", { agent })).events.at(-1);
    assert.equal(draft.kind, "assistant_message");
    assert.match(draft.text, /手机/);
    assert.match(draft.text, /电脑/);
    assert.equal(agents()[0]!.status, "done");
    assert.equal(agents()[0]!.statusNote, draft.text);
    assert.equal((await mockApi.call(deviceId, "terminal.read", { agent })).text, draft.text);
    drafts.add(draft.text);
  }
  assert.equal(drafts.size, choices.length);
  assert.ok(drafts.size > 1);
});
