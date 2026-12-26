import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { type Agent, type Notice, noticeIdentity } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";

const second = 1000, minute = 60 * second;
const long = minute, short = second;
const epoch = Date.now();
const deviceId = "host";
const title = "打包校验";
function agent(id: string, status: Agent["status"], statusSince?: number, fields?: Partial<Agent>): Agent {
  return { deviceId, key: deviceId + "/hc:" + id, localId: id, source: "hc", harness: "codex", title: title + id,
    programPid: process.pid, sessionKey: "codex:" + id, turn: 1, updatedAt: epoch, status, isShell: false, statusSince, ...fields };
}

function fixture(t: TestContext) {
  const store = new Store(":memory:");
  const notices: Notice[] = [];
  const pending: Array<() => Promise<void>> = [];
  const state = {
    agents: [] as Agent[], now: epoch, requests: 0, looks: 0,
    text: "成了\n已核实构建日志，全部检查通过，正式包在产物目录。",
    beforeLook: undefined as (() => void) | undefined,
    beforeRead: undefined as (() => void) | undefined,
  };
  const host: AssistantHost = {
    devices: () => [{ id: deviceId, kind: "host", name: "host", platform: "darwin",
      online: true, createdAt: epoch, lastSeenAt: state.now }],
    agents: () => state.agents, toViewers() {}, log() {},
    call: (async (_device: string, method: string, params: { agent: string }) => {
      state.requests++;
      const a = state.agents.find(item => item.key === params.agent);
      state.beforeRead?.();
      if (method === "terminal.read") return { text: "构建结束，检查全部通过。" };
      if (method === "session.events") return { events: [{
        session: a?.sessionKey, ts: state.now, id: "event-" + params.agent, kind: "assistant_message",
        text: "构建日志：校验任务执行完成，产物已生成。", pos: "1",
      }] };
      throw new Error("unexpected host call: " + method);
    }) as AssistantHost["call"],
  };
  const assistant = new Assistant({
    store, host, now: () => state.now, minTurnMs: 0, deskTurnMs: 0, noticeGapMs: 0, batchSize: 2, promptEpoch: 0,
    llm: async () => {
      state.looks++;
      state.beforeLook?.();
      return { model: "fixture", stopReason: "end_turn", content: [{ type: "text", text: state.text }] };
    },
  });
  t.after(() => { assistant.close(); store.close(); });
  assistant.onNotice(n => notices.push(n));
  // Drive the real wake, projection, gateway and storage paths. Only the
  // scheduling clock is virtual; no sleep, real host, IM or external LLM.
  assistant["later"] = (_ms, fn) => { pending.push(fn); };
  const publish = (...agents: Agent[]) => {
    state.agents = agents;
    assistant.onAgents(deviceId, agents);
  };
  async function run() {
    const jobs = pending.splice(0);
    for (const job of jobs) await job();
  }
  const one = () => {
    assert.equal(notices.length, 1);
    return notices[0]!;
  };
  return { assistant, state, publish, run, one, notices };
}

test("actual stop freezes a host-clock interval, worker flag and identity before delayed wake and SQLite replay", async t => {
  const { assistant, state, publish, run, one } = fixture(t);
  const start = epoch - long;
  publish(agent("a", "working", start, { title: "子代理 · 打包" }));
  state.now += long;
  const stopped = agent("a", "done", start + short);
  publish(stopped);
  publish({ ...stopped, title: "完成检查" });
  state.now += long;
  await run();
  const notice = one();
  assert.equal(notice.targetIdentity, noticeIdentity(stopped));
  assert.equal(notice.elapsedMs, short);
  assert.equal(notice.isSubagent, true);
  assert.equal(notice.completionMembers, undefined);
  const replay = assistant.noticesSince(epoch - 1).find(n => n.id === notice.id);
  assert.equal(replay?.elapsedMs, short);
  assert.equal(replay?.isSubagent, true);
  assert.equal(replay?.targetIdentity, notice.targetIdentity);
});

test("interval without host boundaries needs a continuous observed edge and is frozen before queue time", async t => {
  const { state, publish, run, one } = fixture(t);
  publish(agent("a", "idle"));
  publish(agent("a", "working"));
  state.now += short;
  publish(agent("a", "working"));
  state.now += short;
  publish(agent("a", "done"));
  state.now += long;
  await run();
  assert.equal(one().elapsedMs, 2 * short);
});

test("missing onset is unknown, never a synthetic zero or a mix of relay and host clocks", async t => {
  const { state, publish, run, one } = fixture(t);
  publish(agent("a", "working", epoch - long));
  state.now += short;
  publish(agent("a", "done"));
  state.now += long;
  await run();
  assert.ok(!("elapsedMs" in one()));
});

test("batch uses the actual stable members, each with its own duration, worker flag and target identity", async t => {
  const { state, publish, run, one } = fixture(t);
  const ids = ["z", "a", "other"];
  publish(...ids.map(id => agent(id, "working", epoch)));
  state.now += long;
  const longDone = agent("z", "done", epoch + long);
  const worker = agent("a", "done", epoch + short, { title: "子代理 · 归档" });
  publish(longDone, worker, agent("other", "working", epoch));
  await run();
  const notice = one();
  assert.equal(notice.agent, undefined);
  assert.equal(notice.elapsedMs, undefined);
  assert.equal(notice.isSubagent, undefined);
  assert.deepEqual(notice.completionMembers, [
    { agent: worker.key, elapsedMs: short, targetIdentity: noticeIdentity(worker), isSubagent: true },
    { agent: longDone.key, elapsedMs: long, targetIdentity: noticeIdentity(longDone) },
  ]);
});

for (const [name, fields] of Object.entries({
  process: { programPid: process.pid + 1 }, clear: { sessionClearedAt: epoch },
  session: { sessionKey: "codex:new" }, turn: { turn: 2 },
})) {
  test("queued stop never wakes a replacement " + name, async t => {
    const { state, publish, run, notices } = fixture(t);
    publish(agent("a", "working", epoch - long));
    publish(agent("a", "done", epoch));
    publish(agent("a", "done", epoch, fields));
    await run();
    assert.equal(state.requests, 0);
    assert.deepEqual(notices, []);
  });
}

for (const hook of ["beforeRead", "beforeLook"] as const) {
  test(hook + ": a stale wake cannot publish when the same agent has moved to a new run", async t => {
    const { state, publish, run, notices } = fixture(t);
    publish(agent("a", "working", epoch - long));
    publish(agent("a", "done", epoch));
    state[hook] = () => publish(agent("a", "working", epoch, { turn: 2 }));
    await run();
    assert.ok(state.requests);
    if (hook === "beforeRead") assert.equal(state.looks, 0);
    else assert.equal(state.looks, 1);
    assert.deepEqual(notices, []);
  });
}

test("a removed owner cannot be revived by an identical snapshot before the delay expires", async t => {
  const { publish, run, notices } = fixture(t);
  publish(agent("a", "working", epoch - long));
  const stopped = agent("a", "done", epoch);
  publish(stopped);
  publish();
  publish(stopped);
  await run();
  assert.deepEqual(notices, []);
});

test("delegated success at a block uses that exact edge, not the model's response time", async t => {
  const { state, assistant, publish, run, one } = fixture(t);
  const a = agent("a", "working", epoch);
  publish(a);
  assistant["followThrough"].registerCommitment({
    agentKey: a.key, agentHandle: title, userOriginalRequest: "核实打包结果", delegatedText: "检查构建日志和产物",
  });
  state.now += long;
  const blocked = agent("a", "blocked", epoch + short);
  publish(blocked);
  await run();
  assert.equal(one().verdict, "ok");
  assert.equal(one().elapsedMs, short);
  assert.equal(one().targetIdentity, noticeIdentity(blocked));
});

test("failed work stays an error, never folded into an ordinary short batch", async t => {
  const { state, publish, run, notices } = fixture(t);
  state.text = "没成\n构建校验失败，需要检查构建环境。";
  publish(agent("a", "working", epoch), agent("b", "working", epoch));
  const error = agent("a", "done", epoch + short, { errored: true, statusNote: "编译失败" });
  publish(error, agent("b", "done", epoch + short));
  await run();
  const sent = notices.find(n => n.agent === error.key);
  assert.equal(sent?.verdict, "failed");
  assert.equal(sent?.completionMembers, undefined);
});

for (const hook of ["beforeRead", "beforeLook"] as const) {
  test(hook + ": a retired batch member cannot leak its notice, body, or cooldown into the live cohort", async t => {
    const { state, assistant, publish, run, one } = fixture(t);
    const stale = agent("old", "done", epoch + long);
    const live = agent("keep", "done", epoch + short);
    publish(agent("old", "working", epoch), agent("keep", "working", epoch));
    publish(stale, live);
    state[hook] = () => publish(agent("old", "working", epoch + long, { turn: 2 }), live);
    await run();
    const notice = one();
    assert.deepEqual(notice.completionMembers, [
      { agent: live.key, elapsedMs: short, targetIdentity: noticeIdentity(live) },
    ]);
    assert.equal(assistant["lastNotice"].has(stale.key + ":done"), false);
    assert.equal(assistant["lastWakeEventId"].has(stale.key), false);
    if (hook === "beforeLook") {
      assert.equal(state.looks, 1);
      assert.equal(notice.verdict, "stopped");
      assert.doesNotMatch(notice.body, /正式包|old/);
    }
  });
}

test("batch member set is checked again before any further host reads and before dispatch", async t => {
  const { state, publish, run, notices } = fixture(t);
  const ids = ["first", "second"];
  publish(...ids.map(id => agent(id, "working", epoch)));
  publish(...ids.map(id => agent(id, "done", epoch + long)));
  state.beforeRead = () => publish();
  await run();
  assert.equal(state.requests, 1);
  assert.equal(state.looks, 0);
  assert.deepEqual(notices, []);
});

test("the same key and timestamp after a second working edge cannot resurrect the first in-flight wake", async t => {
  const { state, publish, run, notices } = fixture(t);
  const stopped = agent("a", "done", epoch + short);
  publish(agent("a", "working", epoch));
  publish(stopped);
  state.beforeLook = () => {
    state.beforeLook = undefined;
    publish(agent("a", "working", epoch - long));
    publish(stopped);
  };
  await run();
  assert.equal(notices.length, 0);
  await run();
  assert.deepEqual(notices.map(n => n.elapsedMs), [long + short]);
});

test("a repeated start timestamp copied to the stop is not a zero-duration measurement", async t => {
  const { publish, run, one } = fixture(t);
  publish(agent("a", "working", epoch));
  publish(agent("a", "done", epoch));
  await run();
  assert.equal(one().elapsedMs, undefined);
});

test("working to unknown then done cannot inherit the first working span", async t => {
  const { publish, run, notices } = fixture(t);
  publish(agent("a", "working", epoch));
  publish(agent("a", "unknown", epoch + short));
  publish(agent("a", "done", epoch + long));
  await run();
  assert.deepEqual(notices, []);
});

test("host pair wins even when delayed relay observation would make a long task sound short", async t => {
  const { publish, run, state, one } = fixture(t);
  publish(agent("a", "idle"));
  publish(agent("a", "working", epoch - long));
  state.now += short;
  publish(agent("a", "done", epoch));
  await run();
  assert.equal(one().elapsedMs, long);
});

test("continued work on a new turn discards the old start and worker evidence", async t => {
  const { publish, run, one } = fixture(t);
  publish(agent("a", "working", epoch - long, { name: "子代理" }));
  publish(agent("a", "working", epoch, { turn: 2 }));
  publish(agent("a", "done", epoch + short, { turn: 2 }));
  await run();
  assert.equal(one().elapsedMs, short);
  assert.equal(one().isSubagent, undefined);
});

test("a host start supplied on a later working frame beats delayed delivery", async t => {
  const { publish, run, one } = fixture(t);
  publish(agent("a", "working"));
  publish(agent("a", "working", epoch));
  publish(agent("a", "done", epoch + long));
  await run();
  assert.equal(one().elapsedMs, long);
});

test("positive worker identification on a repeated stop is retained even if later titles omit it", async t => {
  const { publish, run, one } = fixture(t);
  const stopped = agent("a", "done", epoch);
  publish(agent("a", "working", epoch - long));
  publish(stopped);
  publish({ ...stopped, title: "子代理 · 归档" });
  publish(stopped);
  await run();
  assert.equal(one().isSubagent, true);
  assert.equal(one().elapsedMs, long);
});

test("a replacement blocked prompt keeps only the latest human request armed", async t => {
  const { publish, run, state, one } = fixture(t);
  const prompt = (message: string) => agent("a", "blocked", epoch, {
    interaction: { kind: "question", source: "structured_tool", prompt: message },
  });
  state.text = "等你\n请决定采用哪一种构建方案。";
  publish(agent("a", "working", epoch - short));
  publish(prompt("选第一个目标吗？"));
  const latest = prompt("选第二个目标吗？");
  publish(latest);
  publish(latest);
  await run();
  assert.equal(state.looks, 1);
  assert.equal(one().targetIdentity, noticeIdentity(latest));
  assert.equal(one().kind, "blocked");
  assert.equal(one().verdict, "decide");
  assert.equal(one().elapsedMs, undefined);
});

for (const kind of ["done", "blocked", "permission"] as const) {
  test(kind + ": model prose cannot turn an explicit failure or a live user gate into a short success", async t => {
    const { assistant, publish, run, one } = fixture(t);
    const a = agent("a", "working", epoch);
    publish(a);
    assistant["followThrough"].registerCommitment({
      agentKey: a.key, agentHandle: title, userOriginalRequest: "核实打包结果", delegatedText: "检查构建日志和产物",
    });
    const stopped = kind === "permission"
      ? agent("a", "blocked", epoch + short, { interaction: { kind, source: "terminal", prompt: "是否允许写入？" } })
      : agent("a", kind, epoch + short, { errored: true, statusNote: "编译中断" });
    publish(stopped);
    await run();
    const notice = one();
    assert.equal(notice.verdict, kind === "permission" ? "decide" : "failed");
    assert.equal(notice.kind, kind === "done" ? "done" : "blocked");
    assert.doesNotMatch(notice.body, /正式包在产物目录/);
    if (kind !== "done") assert.equal(notice.elapsedMs, undefined);
  });
}

test("successful first wake excludes the later failed member even if its own timer has not fired", async t => {
  const { publish, run, notices } = fixture(t);
  publish(agent("success", "working", epoch), agent("failed", "working", epoch));
  const failed = agent("failed", "done", epoch + short, { errored: true, statusNote: "校验失败" });
  publish(agent("success", "done", epoch + long), failed);
  await run();
  assert.equal(notices.find(n => n.agent === failed.key)?.verdict, "failed");
  assert.equal(notices.some(n => n.completionMembers), false);
});

for (const edge of ["first", "last"] as const) {
  test(edge + " batch read restarting both owners never inspects the next run or calls the model", async t => {
    const { state, publish, run, notices } = fixture(t);
    const ids = ["left", "right"];
    publish(...ids.map(id => agent(id, "working", epoch)));
    publish(...ids.map(id => agent(id, "done", epoch + long)));
    const restartAfter = edge === "first" ? 1 : ids.length;
    state.beforeRead = () => {
      if (state.requests === restartAfter) publish(...ids.map(id => agent(id, "working", epoch + long, { turn: 2 })));
    };
    await run();
    assert.equal(state.requests, restartAfter);
    assert.equal(state.looks, 0);
    assert.deepEqual(notices, []);
  });
}

test("a legacy terminal without wire identity still retires a replaced local question", async t => {
  const { publish, run, state, one, notices } = fixture(t);
  const prompt = (message: string) => agent("a", "blocked", epoch, {
    programPid: undefined, sessionKey: undefined,
    interaction: { kind: "question", source: "terminal", prompt: message },
  });
  state.text = "等你\n请明确打包方案。";
  publish({ ...prompt("旧输入"), status: "working", interaction: undefined });
  publish(prompt("旧问题"));
  const latest = prompt("新问题");
  state.beforeLook = () => {
    state.beforeLook = undefined;
    publish(latest);
  };
  await run();
  assert.equal(state.looks, 1);
  assert.equal(state.agents[0], latest);
  assert.equal(notices.length, 0);
  await run();
  assert.equal(state.looks, 2);
  assert.equal(one().targetIdentity, undefined);
  assert.equal(one().verdict, "decide");
});
