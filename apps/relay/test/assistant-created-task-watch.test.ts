import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Agent, FirstTask, Notice, Reminder } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

const key = "local/hc:worker";
const task = "检查清单";
const answer = "清单已逐条核对，没有遗漏。";

async function create(t: TestContext, input: Record<string, unknown>, delivery: FirstTask = "started", confirm = false, earlyDone = false) {
  const store = new Store(":memory:");
  const requests: LlmRequest[] = [];
  const sent: unknown[] = [];
  const notices: Notice[] = [];
  let agents: Agent[] = [];
  const assistant = new Assistant({
    store, confirm: confirm ? "always" : "never", doneDelayMs: 0, blockedDelayMs: 0, promptEpoch: 0,
    host: {
      devices: () => [{ id: "local", name: "本机", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }],
      agents: () => agents, log() {}, toViewers() {},
      call: (async (_device: string, method: string, params: unknown) => {
        if (method === "spaces.list") return {
          canCreate: true, typesTask: true, spaces: [], folders: [],
          launchers: [{ id: "worker", label: "助手", takesTask: delivery === "started" }],
        };
        if (method === "agent.create") {
          sent.push(params);
          if (earlyDone) publish("done");
          return { agent: key, space: "space", terminal: "worker", task: delivery };
        }
        if (method === "session.events") return { events: [
          { id: "1", session: "job", ts: 1, kind: "user_message", text: task },
          { id: "2", session: "job", ts: 2, kind: "assistant_message", text: answer },
        ] };
        if (method === "terminal.capture") return { text: answer };
        throw new Error(`unexpected call ${method}`);
      }) as AssistantHost["call"],
    },
    llm: async req => {
      requests.push(req);
      if (requests.length === 1) return {
        model: "test", stopReason: "tool_use", content: [{
          type: "tool_use", name: "create_agent", id: "create", input: { launcher: "worker", device: "local", task, ...input },
        }],
      };
      const text = requests.length === 2 ? "已收到。" : `成了\n${answer}`;
      return { model: "test", stopReason: "end_turn", content: [{ type: "text", text }] };
    },
  });
  t.after(() => { assistant.close(); store.close(); });
  const notice = new Promise<Notice>(resolve => assistant.onNotice(n => { notices.push(n); resolve(n); }));
  const publish = (status: Agent["status"]) => {
    agents = [{ key, deviceId: "local", localId: "worker", source: "hc", harness: "worker", title: task,
      isShell: false, updatedAt: 1, sessionKey: "job", status }];
    assistant.onAgents("local", agents);
  };
  assistant.onAgents("local", []);
  assistant.say(task, { id: "viewer", name: "我" });
  await (assistant as unknown as { chain: Promise<void> }).chain;
  return { assistant, store, requests, sent, publish, notices, notice };
}

test("a dispatched task is watched by default and its verified answer is reported once", { timeout: 5000 }, async t => {
  const { assistant, store, sent, requests, publish, notices, notice } = await create(t, {});
  const state = assistant.state();
  assert.equal(state.busy, false);
  assert.equal(sent.length, 1);
  assert.equal(state.reminders.length, 1);
  assert.equal(state.reminders[0]?.agent, key);
  assert.equal(state.reminders[0]?.until, "finished");
  assert.deepEqual(store.listReminders<Reminder>(), state.reminders);
  assert.match(JSON.stringify(requests[0]?.tools.find(tool => tool.name === "create_agent")), /"watch"/);
  assert.match(requests[0]!.system, /已交给后台处理，完成后会第一时间提醒你，期间可以继续跟我聊/);
  assert.match(JSON.stringify(requests[1]?.messages), /提醒/);
  publish("working");
  publish("done");
  publish("done");
  const report = await notice;
  assert.equal(report.kind, "reminder");
  assert.equal(report.agent, key);
  assert.match(requests.at(-1)!.messages[0]!.content.toString(), /清单已逐条核对/);
  assert.equal(report.body, answer);
  assert.equal(notices.length, 1);
  assert.deepEqual(store.listReminders(), []);
  assert.deepEqual(assistant.state().reminders, []);
});

test("an undelivered task, blank task or explicit opt-out never subscribes", async t => {
  for (const [input, delivery] of [[{ watch: false }, "started"], [{ task: " " }, "started"], [{}, "failed"]] as const) {
    const { assistant, sent } = await create(t, input, delivery);
    assert.equal(sent.length, 1);
    assert.equal(assistant.state().reminders.length, 0);
    assert.doesNotMatch(assistant.state().items.find(item => item.action)?.action?.result ?? "", /提醒/);
  }
});

test("a typed task waits for human confirmation, preserves the watch choice and reports a block", { timeout: 5000 }, async t => {
  for (const watch of [false, true]) {
    const { assistant, sent, publish, notice } = await create(t, { watch }, "typed", true);
    assert.equal(assistant.state().reminders.length, 0);
    assert.equal(sent.length, 0);
    const action = assistant.state().items.find(item => item.action?.state === "pending")?.action;
    assert.ok(action);
    await assistant.decide(action.id, "confirm");
    await assistant.decide(action.id, "confirm");
    assert.equal(sent.length, 1);
    assert.equal(assistant.state().reminders.length, watch ? 1 : 0);
    if (watch) {
      publish("working");
      publish("blocked");
      assert.equal((await notice).kind, "reminder");
    }
  }
});

for (const earlyDone of [false, true]) {
  test(`a fast task publishes only done ${earlyDone ? "before" : "after"} the create response`, { timeout: 5000 }, async t => {
    const { publish, notice } = await create(t, {}, "started", false, earlyDone);
    if (!earlyDone) publish("done");
    assert.equal((await notice).kind, "reminder");
  });
}

test("a reminder storage failure never turns one accepted task into a failed dispatch", async t => {
  const { assistant, sent, store } = await create(t, {}, "started", true);
  const action = assistant.state().items.find(item => item.action?.state === "pending")?.action;
  assert.ok(action);
  store.putReminder = () => { throw new Error("storage unavailable"); };
  const confirmed = await assistant.decide(action.id, "confirm");
  assert.equal(confirmed.action?.state, "done");
  assert.match(confirmed.action?.result ?? "", /提醒未能保存/);
  assert.deepEqual(assistant.state().reminders, []);
  assert.equal(sent.length, 1);
});
