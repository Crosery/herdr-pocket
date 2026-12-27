import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  PROJECT_STATUS_RPC_MS, type Device, type ProjectStatusSnapshot, type RpcMethod, type RpcParams, type RpcResult,
} from "@herdr-pocket/protocol";
import { ProjectBotRuntime } from "../src/assistant/projectBotRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import { createLlmSubagentRunner } from "../src/assistant/fiveLayerTools.ts";
import { RuntimeVaultInjector } from "../src/assistant/safetyBoundary.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";

const progressQuestion = "目前的项目进度是";
const readTool = "read_project_progress";
const projectId = "sample-project";
function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  const device: Device = { id: randomUUID(), name: "工作机", kind: "host", online: true, createdAt: Date.now(), lastSeenAt: Date.now() };
  const target = { name: "协作", projectId, deviceId: device.id, spaceId: randomUUID(), repoPath: "/workspace/" + randomUUID() };
  const outside = randomUUID();
  const snapshot: ProjectStatusSnapshot = {
    state: "checked", observedAt: Date.now(), sessions: { idle: 0, done: 1, working: 2, blocked: 3, unknown: 0 },
    git: { state: "checked", staged: 4, unstaged: 5, conflicts: 0 },
  };
  const wire: unknown[] = [];
  const model: LlmRequest[] = [];
  const result: LlmResult = { model: "fixture", stopReason: "end_turn", content: [{ type: "text", text: "未使用项目工具" }] };
  const runner = createLlmSubagentRunner(() => async req => { model.push(req); return structuredClone(result); }, new RuntimeVaultInjector());
  let fetch = async (): Promise<unknown> => ({ ...snapshot, outside });
  const service = new ProjectBotRuntime({
    store: new ProjectBotStore(db), collaboration: {
      runner,
      host: {
        devices: () => [{ ...device, id: randomUUID(), online: true }, device],
        agents: () => [],
        async call<M extends RpcMethod>(to: string, method: M, params: RpcParams<M>, timeout?: number) {
          wire.push({ to, method, params, timeout });
          return await fetch() as RpcResult<M>;
        },
      },
    },
  });
  const c = service.collaboration;
  t.after(() => { c.close(); db.close(); });
  service.createBot(target);
  service.createItem(projectId, { title: outside, summary: outside, status: "needs_you" });
  service.createBot({ name: target.name, projectId: "elsewhere", repoPath: target.repoPath });
  service.createItem("elsewhere", { title: outside, status: "done" });
  const room = c.openDirectRoom(projectId);
  const idle = () => c.bridge.engine.waitForIdle();
  const latest = () => c.openDirectRoom(projectId).messages.at(-1)!;
  const ask = async (text: string, requestId = String(randomUUID()), auth?: () => boolean) => {
    const posted = c.postRoomMessage(room.roomId, text, requestId, auth);
    await idle();
    return { posted, response: latest() };
  };
  return { service, c, room, device, target, model, wire, snapshot, result, outside, idle, latest, ask,
    onRead(fn: () => Promise<unknown>) { fetch = fn; } };
}

test("one progress question returns live referenced counts and scoped ledger, not a form or a speculative model answer", async t => {
  const f = fixture(t);
  const id = randomUUID();
  const { response, posted } = await f.ask(progressQuestion, id);
  assert.equal(response.role, "bot");
  assert.equal(response.runStatus, "answered");
  assert.equal(response.replyToMessageId, posted.message.messageId);
  assert.match(response.text, /2 个.*工作中/);
  assert.match(response.text, /3 个.*阻塞/);
  assert.match(response.text, /1 项.*需要你/);
  assert.match(response.text, /已暂存 4.*未暂存 5/);
  assert.match(response.text, /空间会话/);
  assert.doesNotMatch(response.text, /%|提供项目|填写|已交付|1 项已完成/);
  for (const key of [f.outside, f.target.spaceId, f.target.repoPath, f.device.id]) assert.ok(!response.text.includes(key));
  assert.equal((await f.ask(progressQuestion, id)).posted.deduplicated, true);
  assert.deepEqual(f.model, []);
  assert.deepEqual(f.wire, [{ to: f.device.id, method: "workspace.projectStatus",
    params: { repoPath: f.target.repoPath, spaceId: f.target.spaceId }, timeout: PROJECT_STATUS_RPC_MS }]);
  f.snapshot.sessions.working = 0;
  f.snapshot.sessions.blocked = 0;
  f.snapshot.git = { state: "checked", staged: 0, unstaged: 0, conflicts: 0 };
  const next = (await f.ask("项目进展怎么样？")).response.text;
  assert.notEqual(next, response.text);
  assert.doesNotMatch(next, /2 个.*工作中|已暂存 4/);
  assert.match(next, /工作区干净|没有未提交/);
  assert.equal(f.wire.length, 2);
});

test("no host switching or invented progress when the exact binding cannot be verified", async t => {
  const f = fixture(t);
  f.device.online = false;
  const offline = await f.ask("项目进度");
  assert.match(offline.response.text, /离线|不在线/);
  assert.match(offline.response.text, /1 项.*需要你/);
  assert.doesNotMatch(offline.response.text, /工作区干净|已暂存|0 个阻塞/);
  assert.deepEqual(f.wire, []);
  f.device.online = true;
  for (const value of [{ state: "unavailable", reason: "changed" }, { ...f.snapshot, git: { state: "checked" } },
    { ...f.snapshot, sessions: { ...f.snapshot.sessions, blocked: -1 } }]) {
    f.onRead(async () => value);
    const answer = (await f.ask(progressQuestion)).response;
    assert.doesNotMatch(answer.text, /工作区干净|已暂存|2 个.*工作中/);
    assert.match(answer.text, /未能核实|变更|已变化/);
  }
  f.onRead(async () => { throw new Error(f.outside); });
  const failed = await f.ask(progressQuestion);
  assert.match(failed.response.text, /未能核实/);
  assert.ok(!failed.response.text.includes(f.outside));
});

test("only the actual bound direct gets a zero-argument project reader; an invented target never reaches the host", async t => {
  const f = fixture(t);
  const message = "帮我分析下当前的工作安排";
  const group = f.c.createRoom({ name: "多人讨论", memberBotIds: [projectId], replyMode: "lead" });
  f.c.postRoomMessage(group.roomId, progressQuestion, randomUUID());
  await f.idle();
  assert.deepEqual(f.model.at(-1)?.tools, []);
  const unbound = f.c.openDirectRoom("elsewhere");
  f.c.postRoomMessage(unbound.roomId, message, randomUUID());
  await f.idle();
  assert.deepEqual(f.model.at(-1)?.tools, []);
  f.result.stopReason = "tool_use";
  f.result.content = [{ type: "tool_use", name: readTool, id: randomUUID(), input: { agent: f.outside } }];
  const bad = await f.ask(message);
  assert.equal(bad.response.runStatus, "failed");
  assert.deepEqual(f.model.at(-1)?.tools.map(tool => tool.name), [readTool]);
  assert.equal(f.model.at(-1)?.toolChoice, "auto");
  assert.deepEqual(f.wire, []);
  f.result.content = [{ type: "tool_use", name: readTool, id: randomUUID(), input: {} }];
  const good = await f.ask(message);
  assert.match(good.response.text, /已暂存 4/);
  assert.equal(f.wire.length, 1);
  assert.ok(!JSON.stringify(f.model).includes(f.target.repoPath));
});

for (const event of ["revoke", "stop", "rebind", "recreate"] as const) {
  test("a read returning after " + event + " cannot publish progress or release another job", async t => {
    const f = fixture(t);
    let authorized = true;
    let resolve!: (value: unknown) => void;
    const promise = new Promise<unknown>(yes => { resolve = yes; });
    f.onRead(() => promise);
    const turn = f.ask(progressQuestion, randomUUID(), () => authorized);
    await new Promise<void>(res => setImmediate(res));
    const calls = f.wire.length;
    if (event === "revoke") authorized = false;
    if (event === "stop") f.c.stopRoom(f.room.roomId);
    if (event === "rebind") {
      f.service.updateBot(projectId, { spaceId: randomUUID() });
      f.service.updateBot(projectId, { spaceId: f.target.spaceId });
    }
    if (event === "recreate") { f.service.deleteBot(projectId); f.service.createBot(f.target); }
    resolve(f.snapshot);
    await turn;
    assert.equal(calls, 1);
    const reopened = f.c.openDirectRoom(projectId);
    assert.equal(reopened.busy, false);
    assert.ok(!JSON.stringify(reopened.messages).includes("已暂存"));
    if (event === "recreate") assert.equal(reopened.messages.length, 0);
    else assert.equal(reopened.messages.at(-1)?.runStatus, "stopped");
  });
}

test("a truncated or contradictory tool receipt is not a trusted project query", async t => {
  const f = fixture(t);
  f.result.content = [{ type: "tool_use", name: readTool, input: {}, id: randomUUID() }];
  for (const reason of [null, "end_turn", "max_tokens", "length", "cancelled"]) {
    f.result.stopReason = reason;
    const { response } = await f.ask("请核实还没完成的事项");
    assert.equal(response.runStatus, "failed", String(reason));
    assert.equal(f.wire.length, 0);
  }
});

test("host recreation or loss of connectivity during the check never returns an old host snapshot", async t => {
  for (const mode of ["offline", "recreated"] as const) {
    const f = fixture(t);
    f.onRead(async () => {
      if (mode === "offline") f.device.online = false;
      else f.device.createdAt++;
      return f.snapshot;
    });
    const { response } = await f.ask(progressQuestion);
    assert.doesNotMatch(response.text, /已暂存|工作中|个阻塞/);
    assert.match(response.text, /未能核实/);
  }
});
