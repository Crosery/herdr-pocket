// Local integration: viewer HTTP -> in-memory relay DB -> authenticated WS -> real host
// handler -> disposable Git worktree -> linked direct receipt, read back over HTTP.
// The session inventory is a controlled fixture; no model, personal agents or paid service.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import {
  BOT_DIRECT_ROOM_PATH, BOT_ROOMS_API_PREFIX, PROJECT_BOT_API_PREFIX, PROJECT_STATUS_RPC_MS, PROTOCOL_VERSION,
} from "../../packages/protocol/src/index.ts";
import { Relay } from "../../apps/relay/src/server.ts";
import { ownerHost } from "../../apps/hostd/test/ownerOperationsHarness.ts";
import { handoffHost } from "../../apps/hostd/test/projectHandoffHarness.ts";

const { WebSocket } = createRequire(new URL("../../apps/relay/package.json", import.meta.url))("ws");
const TURNS = 3; // Pending and changed snapshots, plus a stale binding.

async function withProject(t, run, handoff = false) {
    const adminToken = randomUUID();
    const logs = [];
    let modelCalls = 0;
    const relay = new Relay({
      dbPath: ":memory:", adminToken, log: line => logs.push(line),
      releasePollIntervalMs: 0, autoSyncUiBundles: false, pluginModelSyncIntervalMs: 0,
      llm: async () => { modelCalls++; throw new Error("unexpected model"); },
    });
    const port = await relay.listen(0, "localhost");
    const { device, token } = relay.store.createDevice({ name: "项目工作机", kind: "host" });
    const viewer = relay.store.createDevice({ name: "查看端", kind: "viewer" });
    const socket = new WebSocket("ws://localhost:" + port + "/v1/ws", { headers: { authorization: "Bearer " + token } });
    t.after(async () => { socket.terminate(); await relay.close(); });
    const inbox = on(socket, "message", { signal: t.signal });
    const fixture = (handoff ? handoffHost : ownerHost)(t, {
      readOnly: !handoff, config: { deviceId: device.id, token, name: device.name, server: "https://pocket.example.com" },
    });
    const { host, base, unsafe } = fixture;
    const other = join(base, "elsewhere");
    const repoPath = handoff ? fixture.root : join(base, "project");
    if (!handoff) mkdirSync(repoPath);
    mkdirSync(other);
    execFileSync("git", ["-C", repoPath, "init", "-q"], { windowsHide: true });
    const privateName = randomUUID() + ".txt";
    const evidenceFile = join(repoPath, privateName);
    writeFileSync(evidenceFile, randomUUID());
    const terminals = [repoPath, repoPath, other].map(cwd => ({
      address: randomUUID(), state: "live", cwd, status: { state: "blocked", app: "codex", msg: privateName },
    }));
    const space = (folder, group) => ({
      folder, id: randomUUID(), name: "同名项目", tabs: group.map(term => ({
        id: randomUUID(), root: { id: randomUUID(), type: "block", content: { terminal: term.address } },
      })),
    });
    const selected = handoff ? fixture.selected : space(repoPath, terminals.slice(0, 2));
    const outside = handoff ? fixture.sameFolder : space(other, terminals.slice(2));
    if (!handoff) {
      host.hc.docGet = async () => ({ version: 1, value: { spaces: [outside, selected] } });
      host.hc.listAll = async () => structuredClone(terminals);
    }
    // Only the HC inventory is synthetic. Do not discover local launchers or
    // personal directories as a side effect of the actual spaces.list handler.
    Object.defineProperty(host, "launchers", { value: [] });
    host.suggestFolders = () => [];
    host.app.spaces = async () => [outside, selected].map(({ id, name, folder, tabs }) =>
      ({ id, name, folder, tabs: tabs.length, terminals: tabs.length }));

    const requests = [];
    let connected = false;
    for await (const [bytes] of inbox) {
      const frame = JSON.parse(String(bytes));
      if (frame.type === "snapshot") { connected = true; break; }
    }
    assert.ok(connected);
    socket.on("message", bytes => {
      const rpc = JSON.parse(bytes.toString());
      if (rpc.type !== "rpc") return;
      if (rpc.method !== "workspace.projectStatus" && rpc.method !== "spaces.list" && !(handoff && rpc.method === "workspace.projectHandoff")) {
        unsafe.push(rpc.method);
        return;
      }
      requests.push(rpc);
      void host.handleRpc(rpc, frame => socket.send(JSON.stringify(frame)));
    });
    socket.send(JSON.stringify({ type: "hello", version: PROTOCOL_VERSION }));
    if (handoff) {
      socket.send(JSON.stringify({ type: "agents", agents: host.agents }));
      const received = once(socket, "pong", { signal: t.signal });
      socket.ping();
      await received;
    }

    async function api(path, body, expected) {
      const r = await fetch("http://localhost:" + port + path, {
        headers: { authorization: "Bearer " + viewer.token, "content-type": "application/json" },
        method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, signal: t.signal,
      });
      assert.equal(r.status, expected);
      return r.json();
    }
    await run({ relay, api, device, selected, outside, repoPath, privateName, evidenceFile, terminals, other, requests, fixture });
    assert.equal(modelCalls, 0);
    assert.deepEqual(unsafe, []);
    assert.ok(requests.every(r => r.from === "relay"));
    const diagnostic = JSON.stringify([fixture.logs, logs, relay.store.listAssistantItems(relay.assistant.state().items.length)]);
    assert.ok(!diagnostic.includes(privateName) && !diagnostic.includes(repoPath) && !diagnostic.includes(viewer.token));
    for (const request of requests) {
      if (request.params.leaseId) assert.ok(!diagnostic.includes(request.params.leaseId), "lease escaped via a log or chat item");
    }
}

test("project status follows the verified binding, not a same-name space, a model's claims or a cached reply",
  { timeout: (TURNS + 1) * PROJECT_STATUS_RPC_MS }, async t => withProject(t, async ({
    relay, api, device, selected, repoPath, privateName, evidenceFile, terminals, other, requests,
  }) => {
    const projectId = "sample-project";
    await api(PROJECT_BOT_API_PREFIX, { projectId, name: "进展", deviceId: device.id, repoPath, spaceId: selected.id }, 201);
    const { room } = await api(BOT_DIRECT_ROOM_PATH, { botId: projectId }, 200);
    const path = BOT_ROOMS_API_PREFIX + "/" + room.roomId + "/messages";
    const read = async (text, requestId) => {
      const { message } = await api(path, { text, requestId }, 201);
      await relay.assistant.projectBots.collaboration.bridge.engine.waitForIdle();
      const page = await api(path, undefined, 200);
      const receipt = page.messages.at(-1);
      assert.equal(page.room.busy, false);
      assert.equal(receipt.runId, message.runId);
      assert.equal(receipt.replyToMessageId, message.messageId);
      assert.equal(receipt.runStatus, "answered");
      assert.ok(!receipt.text.includes(repoPath) && !receipt.text.includes(privateName));
      return receipt;
    };
    const text = "目前的项目进度是";
    const requestId = randomUUID();
    const first = await read(text, requestId);
    assert.match(first.text, /2 个阻塞/);
    assert.match(first.text, /未暂存 1/);
    assert.equal((await api(path, { text, requestId }, 200)).deduplicated, true);
    assert.equal(requests.length, 1);
    terminals[0].status.state = "work";
    terminals[1].status.state = "done";
    rmSync(evidenceFile);
    const second = await read("项目进度怎么样？", randomUUID());
    assert.match(second.text, /1 个工作中/);
    assert.match(second.text, /没有未提交/);
    assert.doesNotMatch(second.text, /阻塞|已交付/);
    selected.folder = other;
    const stale = await read(text, randomUUID());
    assert.match(stale.text, /已变化/);
    assert.doesNotMatch(stale.text, /工作中|阻塞|未暂存/);
    assert.equal(requests.length, TURNS);
    for (const rpc of requests) {
      assert.equal(rpc.from, "relay");
      assert.deepEqual(rpc.params, { spaceId: selected.id, repoPath });
    }
    const reopened = (await api(BOT_DIRECT_ROOM_PATH, { botId: projectId }, 200)).room;
    assert.deepEqual(reopened.messages.filter(m => m.role === "bot"), [first, second, stale]);
    t.diagnostic("HTTP/SQLite/WS/host/Git: 3 linked receipts, one deduplicated request, 0 model calls, 0 agent writes");
  }));

// Two discovery/verification pairs, one status read, and room for startup.
const MANAGEMENT_RPCS = 5;
test("paired owner manages a real binding in chat; retry, rename, revoke and cancellation survive a database readback",
  { timeout: (MANAGEMENT_RPCS + 1) * PROJECT_STATUS_RPC_MS }, async t => withProject(t, async ({
    relay, api, device, selected, repoPath, requests,
  }) => {
    selected.name = "移动端";
    const list = async () => (await api(PROJECT_BOT_API_PREFIX, undefined, 200)).bots;
    const ask = async text => {
      const last = () => relay.store.listAssistantItems(relay.assistant.state().items.length)
        .filter(i => i.role === "assistant").at(-1);
      const before = last();
      await api("/v1/assistant/messages", { text }, 200);
      await relay.assistant.chain;
      const answer = last();
      assert.ok(answer?.id && answer.id !== before?.id && !answer.error, "missing persisted answer");
      return answer.text;
    };
    const create = "给「移动端」工作区创建一个协作助理，叫「小桥」，只做一个。";
    assert.match(await ask(create), /已创建.*小桥.*移动端/);
    const bots = await list();
    assert.equal(bots.length, 1);
    const [created] = bots;
    assert.equal(created.spaceId, selected.id);
    assert.equal(created.repoPath, repoPath);
    assert.equal(created.deviceId, device.id);
    assert.match(await ask(create), /已有.*小桥/);
    assert.deepEqual(await list(), bots);
    assert.match(await ask("把协作助理「小桥」改名为「小鹿」"), /已改名|改名为.*小鹿/);
    assert.equal((await list())[0].projectId, created.projectId);
    assert.match(await ask("@小鹿 项目进度怎么样？"), /2 个阻塞/);
    assert.equal(relay.assistant.projectBots.listItems(created.projectId).length, 0);
    const remove = "删除协作助理「小鹿」";
    const confirm = "确认删除协作助理「小鹿」";
    assert.match(await ask(remove), /确认删除/);
    assert.match(await ask("算了吧"), /已取消/);
    assert.match(await ask(confirm), /失效/);
    assert.equal((await list())[0].name, "小鹿");
    assert.match(await ask(remove), /确认删除/);
    assert.match(await ask(confirm), /已删除/);
    assert.deepEqual(await list(), []);
    assert.equal(requests.length, MANAGEMENT_RPCS);
    t.diagnostic("Management: 1 durable creation, 1 retry, 1 rename, 1 verified read, cancellation invalidates approval, 1 confirmed delete");
  }));

test("workspace handoff: busy leader, idle sibling, wrong space, different checkout, stale approval and single confirmed receipt",
  { timeout: (MANAGEMENT_RPCS + 1) * PROJECT_STATUS_RPC_MS }, async t => withProject(t, async ({
    relay, api, device, selected, repoPath, requests, fixture: f,
  }) => {
    const projectId = randomUUID();
    const bots = relay.assistant.projectBots;
    const data = { deviceId: device.id, repoPath, spaceId: selected.id, spaceName: selected.name };
    await api(PROJECT_BOT_API_PREFIX, { ...data, projectId, name: "协作" }, 201);
    await api(PROJECT_BOT_API_PREFIX, { ...data, name: "定向", boundAgentKey: f.main.agent.key }, 201);
    const ask = async text => {
      const last = () => relay.store.listAssistantItems(relay.assistant.state().items.length)
        .filter(i => i.role === "assistant").at(-1);
      const before = last();
      await api("/v1/assistant/messages", { text }, 200);
      await relay.assistant.chain;
      const answer = last();
      assert.ok(answer?.id && answer.id !== before?.id && !answer.error);
      return answer.text;
    };
    const command = "让协作助理「协作」接力：" + f.task;
    const confirm = "确认接力协作助理「协作」";
    assert.match(await ask(command.replace("「协作」", "「定向」")), /指定.*没有改投/);
    assert.ok((await ask(command)).includes(confirm));
    assert.ok(requests.every(r => r.params.stage === "prepare" && !JSON.stringify(r).includes(f.task)));
    assert.equal(f.writes.length, 0);
    f.doc.version++;
    assert.match(await ask(confirm), /已变化/);
    assert.equal(f.writes.length, 0);
    const offer = await ask(command);
    assert.ok(offer.includes(confirm) && offer.includes(f.idle.term.address));
    assert.match(await ask(confirm), /已投递.*未确认完成/);
    assert.match(await ask(confirm), /失效/);
    assert.deepEqual(f.submits, [f.idle.term.address]);
    assert.equal(f.writes.length, 1);
    assert.ok(f.writes[0].task.includes(f.task) && !f.writes[0].task.includes(repoPath));
    const accepted = bots.listItems(projectId).filter(i => bots.store.collaboration.execution(i.itemId)?.status === "sent");
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].sourceAgentKey, f.idle.agent.key);
    assert.match(accepted[0].replies.at(-1).text, /未确认完成/);
    assert.ok(requests.every(r => r.method === "workspace.projectHandoff"));
    t.diagnostic("Real HTTP/SQLite/WS/host queue, simulated HC: 1 confirmed handoff, 0 retargets, 0 duplicate pastes");
  }, true));
