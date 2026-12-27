import assert from "node:assert/strict";
import { test } from "node:test";
import { noticeIdentity, type Agent, type Notice } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { NoticeRuns } from "../src/assistant/noticeStops.ts";
import { Store } from "../src/store.ts";

// The counter on a working hc frame is the number of already finished turns.
// Test with distinct host and viewer clocks, including a delayed short stop.
const second = 1_000;
const long = 65 * second;
const epoch = Date.now();
const owner = { deviceId: "host", key: "host/hc:task", localId: "task", harness: "codex",
  source: "hc", sessionKey: "codex:task", programPid: process.pid, isShell: false } as const;
function frame(status: Agent["status"], turn: Agent["turn"], at: number, more: Partial<Agent> = {}): Agent {
  return { ...owner, status, turn, statusSince: at, updatedAt: at, ...more };
}

test("hc working → next done carries the observed interval and worker evidence, not the old identity", () => {
  for (const start of [0, 96]) for (const duration of [second, long]) {
    const runs = new NoticeRuns();
    const work = frame("working", start, epoch, { title: "子代理 · 校验" });
    const done = frame("done", start + 1, epoch + duration);
    runs.observe(owner.deviceId, [work], epoch + second);
    const since = runs.since(owner.key);
    const [change] = runs.observe(owner.deviceId, [done], epoch + long + second);
    assert.equal(change?.prior, "working");
    const lease = change?.lease;
    assert.ok(lease);
    assert.equal(lease.member.elapsedMs, duration);
    assert.equal(lease.member.isSubagent, true);
    assert.equal(lease.member.targetIdentity, noticeIdentity(done));
    assert.notEqual(lease.member.targetIdentity, noticeIdentity(work));
    assert.equal(runs.since(owner.key), since);
    assert.equal(runs.observe(owner.deviceId, [done], epoch + long * 2).length, 0);
    assert.equal(runs.capture(done), lease, "duplicate delivery preserves the same stop");
    const next = { ...done, turn: start + 2 };
    runs.observe(owner.deviceId, [next], epoch + long * 3);
    assert.equal(runs.current(lease, next), false);
    assert.equal(runs.capture(next)?.member.elapsedMs, undefined, "done → done is not a new work interval");
    assert.equal(runs.since(owner.key), undefined);
  }
});

test("a local clock needs both edges: idle → working → advanced done, but not a seeded working row", () => {
  for (const observed of [false, true]) {
    const runs = new NoticeRuns();
    const work = frame("working", 0, epoch, { statusSince: undefined });
    const done = frame("done", 1, epoch + long, { statusSince: undefined });
    if (observed) runs.observe(owner.deviceId, [frame("idle", 0, epoch)], epoch);
    runs.observe(owner.deviceId, [work], epoch + second);
    runs.observe(owner.deviceId, [done], epoch + second + long);
    assert.equal(runs.capture(done)?.member.elapsedMs, observed ? long : undefined);
  }
});

test("a completed counter never bridges different owners, missing work or an intermediate status", () => {
  const work = frame("working", 1, epoch, { title: "子代理 · 校验" });
  const done = frame("done", 2, epoch + long);
  const gaps: Partial<Agent>[] = [{ turn: 0 }, { turn: 3 }, { turn: undefined }, { programPid: process.pid + 1 },
    { sessionKey: "codex:new" }, { sessionClearedAt: epoch + second }, { harness: "omp" },
    { status: "idle" }, { status: "blocked" }];
  for (const gap of gaps) {
    const runs = new NoticeRuns();
    runs.observe(owner.deviceId, [work], epoch);
    const stop = { ...done, ...gap };
    runs.observe(owner.deviceId, [stop], epoch + long);
    const lease = runs.capture(stop);
    assert.ok(lease);
    assert.equal(lease.member.elapsedMs, undefined, JSON.stringify(gap));
    assert.equal(lease.member.isSubagent, undefined);
  }
  for (const source of ["uniflo", "herdr"] as const) {
    const runs = new NoticeRuns();
    const stop = { ...done, source };
    runs.observe(owner.deviceId, [{ ...work, source }], epoch);
    runs.observe(owner.deviceId, [stop], epoch + long);
    assert.equal(runs.capture(stop)?.member.elapsedMs, undefined);
  }
  for (const turn of [undefined, -1, Number.MAX_SAFE_INTEGER + 1]) {
    const runs = new NoticeRuns();
    const end = { ...done, turn: turn === undefined ? done.turn : turn };
    runs.observe(owner.deviceId, [{ ...work, turn }], epoch);
    runs.observe(owner.deviceId, [end], epoch + long);
    assert.equal(runs.since(owner.key), undefined, "neither wake estimates nor leased work survive a counter gap");
    assert.equal(runs.capture(end)?.member.elapsedMs, undefined);
  }
  for (const cut of ["missing", "disconnect", "unknown", "shell", "working", "blocked"] as const) {
    const runs = new NoticeRuns();
    runs.observe(owner.deviceId, [work], epoch);
    const nextStart = epoch + long - second;
    if (cut === "disconnect") runs.disconnect(owner.deviceId);
    else if (cut === "missing") runs.observe(owner.deviceId, [], nextStart);
    else if (cut === "shell") runs.observe(owner.deviceId, [{ ...work, exitedToShell: true }], nextStart);
    else runs.observe(owner.deviceId, [frame(cut, cut === "working" ? 2 : 1, nextStart)], nextStart);
    runs.observe(owner.deviceId, [done], epoch + long);
    const lease = runs.capture(done);
    assert.ok(lease);
    assert.equal(lease.member.elapsedMs, cut === "working" ? second : undefined, cut);
    assert.equal(lease.member.isSubagent, undefined, cut);
  }
});

test("one hc stop → one delivered and replayable notice, timed at the host, not the delayed wake", async t => {
  for (const [counter, elapsed] of [[0, second], [96, long]] as const) {
    const store = new Store(":memory:");
    const received: Notice[] = [];
    const pending: Array<() => Promise<void>> = [];
    let now = epoch;
    let current = frame("working", counter, epoch);
    const host: AssistantHost = {
      devices: () => [{ id: owner.deviceId, kind: "host", name: "host", platform: "darwin",
        online: true, createdAt: epoch, lastSeenAt: now }],
      agents: () => [current], toViewers() {}, log() {},
      call: (async (_device: string, method: string) => {
        if (method === "terminal.read") return { text: "校验通过。" };
        if (method === "session.events") return { events: [{
          session: current.sessionKey, id: "build", pos: "1", ts: current.statusSince,
          kind: "assistant_message", text: "已核实构建日志，校验全部通过，产物已生成。",
        }] };
        throw new Error("unexpected host call: " + method);
      }) as AssistantHost["call"],
    };
    // Exercise the real wake, publication and SQLite paths. Let both durations
    // reach the notification gate without contacting a model or a device.
    const assistant = new Assistant({
      store, host, now: () => now, minTurnMs: 0, noticeGapMs: 0, promptEpoch: 0,
      llm: async () => ({ model: "fixture", stopReason: "end_turn",
        content: [{ type: "text", text: "成了\n校验通过，构建产物已生成。" }] }),
    });
    t.after(() => { assistant.close(); store.close(); });
    assistant.onNotice(n => received.push(n));
    assistant["later"] = (_delay, job) => { pending.push(job); };
    assistant.onAgents(owner.deviceId, [current]);
    current = frame("done", counter + 1, epoch + elapsed);
    now += long;
    assistant.onAgents(owner.deviceId, [current]);
    assistant.onAgents(owner.deviceId, [{ ...current }]);
    now += long;
    for (const job of pending.splice(0)) await job();
    assert.equal(received.length, 1);
    const sent = received[0]!;
    const restored = assistant.noticesSince(epoch - 1).filter(n => n.id === sent.id);
    assert.equal(restored.length, 1);
    for (const notice of [sent, restored[0]!]) {
      assert.equal(notice.targetIdentity, noticeIdentity(current));
      assert.equal(notice.elapsedMs, elapsed);
      assert.equal(notice.isSubagent, undefined);
      assert.equal(notice.completionMembers, undefined);
    }
  }
});
