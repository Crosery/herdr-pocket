// Real paired-viewer HTTP + WS, model wire adapter, streaming HTTP and SQLite.
// Upstream events are controlled, not a claim about model quality or provider latency.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  BOT_DIRECT_ROOM_PATH, BOT_ROOMS_API_PREFIX, PROJECT_BOT_API_PREFIX, PROTOCOL_VERSION,
  mergeBotRoomLiveReplies,
} from "../../packages/protocol/src/index.ts";
import { Relay } from "../../apps/relay/src/server.ts";
import { makeLlm, DEFAULT_FIRST_BYTE_TIMEOUT_MS } from "../../apps/relay/src/assistant/llm.ts";

const { WebSocket } = createRequire(new URL("../../apps/relay/package.json", import.meta.url))("ws");
const ports = { host: "localhost", port: 0 };

async function fixture(t) {
  const calls = [];
  const hidden = randomUUID();
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    const event = data => res.write("data: " + JSON.stringify(data) + "\n\n");
    const answer = (content, finish_reason) => event({ choices: [{ delta: { content }, finish_reason }] });
    const n = calls.length;
    calls.push({ input, path: req.url, answer, end: () => res.end("data: [DONE]\n\n"),
      interrupt: () => { event({ error: { message: "interrupted" } }); res.end(); } });
    res.writeHead(200, { "content-type": "text/event-stream" });
    event({ choices: [{ delta: { reasoning_content: hidden } }] });
    answer("第" + n + "次：");
  });
  upstream.listen(ports);
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const baseUrl = "http://localhost:" + upstream.address().port + "/v1";
  const logs = [];
  const relay = new Relay({
    dbPath: ":memory:", releasePollIntervalMs: 0, autoSyncUiBundles: false, pluginModelSyncIntervalMs: 0,
    adminToken: randomUUID(), log: line => logs.push(line),
    llm: makeLlm({ targets: ["first", "second"].map(model => ({ model, provider: model, protocol: "openai", baseUrl })) }),
  });
  const port = await relay.listen(ports.port, ports.host);
  t.after(() => relay.close());
  const viewer = relay.store.createDevice({ name: "移动端", kind: "viewer" });
  const viewer2 = relay.store.createDevice({ name: "另一端", kind: "viewer" });
  const peer = relay.store.createDevice({ name: "无查看权限", kind: "host" });
  async function api(path, body, status = 200, token = viewer.token) {
    const response = await fetch("http://localhost:" + port + path, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body), signal: t.signal,
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
    });
    assert.equal(response.status, status, path);
    return response.json();
  }
  const dirty = [];
  async function connect() {
    const ws = new WebSocket("ws://localhost:" + port + "/v1/ws", { headers: { authorization: "Bearer " + viewer2.token } });
    t.after(() => ws.terminate());
    const frames = on(ws, "message", { signal: t.signal });
    async function read(type, roomId) {
      for (;;) {
        const packet = await frames.next();
        assert.ok(!packet.done);
        const frame = JSON.parse(String(packet.value[0]));
        if (frame.type === "bot_room_changed") {
          assert.deepEqual(Object.keys(frame).sort(), ["roomId", "type"]);
          dirty.push(frame.roomId);
        }
        if (frame.type === type && (!roomId || frame.roomId === roomId)) return;
      }
    }
    await read("snapshot");
    ws.send(JSON.stringify({ type: "hello", version: PROTOCOL_VERSION }));
    return {
      async changed(roomId, check) {
        for (;;) {
          await read("bot_room_changed", roomId);
          const page = await api(messages(roomId), undefined, 200, viewer2.token);
          assert.ok(!JSON.stringify(page).includes(hidden));
          const live = mergeBotRoomLiveReplies(page.room, page.liveReplies, [], page.messages);
          assert.deepEqual(live, page.liveReplies);
          if (check(page, live)) return page;
        }
      },
      disconnect: async () => {
        const lost = once(ws, "close");
        ws.close();
        await lost;
        await frames.return();
      },
    };
  }
  const messages = id => BOT_ROOMS_API_PREFIX + "/" + id + "/messages";
  const ids = ["planner", "reviewer"];
  for (const projectId of ids) {
    await api(PROJECT_BOT_API_PREFIX, { projectId, name: projectId, repoPath: "/workspace/" + projectId }, 201);
  }
  const { room: direct } = await api(BOT_DIRECT_ROOM_PATH, { botId: ids[0] });
  const { room: group } = await api(BOT_ROOMS_API_PREFIX, { name: "复核", memberBotIds: ids, replyMode: "all" }, 201);
  const verify = () => {
    assert.ok(calls.every(row => row.input.stream && row.path === "/v1/chat/completions"));
    assert.ok(!JSON.stringify(logs).includes(hidden));
    assert.ok(!JSON.stringify(logs).includes(viewer.token));
    assert.ok(!JSON.stringify(logs).includes(viewer2.token));
    assert.equal(relay.assistant.state().items.length, 0);
  };
  return { relay, connect, api, messages, calls, direct: direct.roomId, group: group.roomId, peer, dirty, verify };
}

test("a direct reply survives reconnection and a real stream failover without merging two attempts",
  { timeout: DEFAULT_FIRST_BYTE_TIMEOUT_MS }, async t => {
    const { connect, api, messages, calls, direct, group, verify, peer } = await fixture(t);
    const first = await connect();
    const path = messages(direct);
    const question = { text: "帮我整理三点", requestId: randomUUID() };
    const { message } = await api(path, question, 201);
    const prefix = await first.changed(direct, (_, rows) => rows[0]?.text === "第0次：");
    assert.equal(prefix.messages.length, 1);
    assert.equal(prefix.liveReplies[0].runId, message.runId);
    assert.equal((await api(path, question)).deduplicated, true);
    assert.equal(calls.length, 1);
    assert.deepEqual((await api(messages(group))).liveReplies, []);
    assert.equal((await api(path + "?requestId=" + message.requestId)).liveReplies, undefined);
    assert.equal((await api(path + "?beforeSequence=" + message.sequence)).liveReplies, undefined);
    await api(path, undefined, 401, peer.token);
    await first.disconnect();
    const again = await connect();
    const history = await api(path + "?afterSequence=" + message.sequence);
    assert.deepEqual(history.messages, []);
    assert.deepEqual(history.liveReplies, prefix.liveReplies);
    calls[0].interrupt();
    const replacement = await again.changed(direct, (_, rows) => rows[0]?.text?.includes("第1次："));
    assert.equal(replacement.liveReplies[0].text, "第1次：");
    assert.ok(replacement.liveReplies[0].revision > prefix.liveReplies[0].revision);
    calls[1].answer("只保留本次", "stop");
    calls[1].end();
    const done = await again.changed(direct, page => !page.room.busy);
    assert.equal(done.messages.length, 2);
    assert.equal(done.messages.at(-1).runId, message.runId);
    assert.equal(done.messages.at(-1).runStatus, "answered");
    assert.equal(done.messages.at(-1).text, "第1次：只保留本次");
    assert.deepEqual(done.liveReplies, []);
    assert.equal(calls.length, 2);
    const second = await api(path, { text: "再问", requestId: randomUUID() }, 201);
    await again.changed(direct, (_, rows) => rows[0]?.runId === second.message.runId && !!rows[0].text);
    assert.ok(calls[2].input.messages.some(x => x.role === "assistant" && x.content === done.messages.at(-1).text));
    calls[2].end(); // EOF without finish_reason cannot promote the tentative text
    const incomplete = await again.changed(direct, page => !page.room.busy);
    assert.equal(incomplete.messages.at(-1).runStatus, "failed");
    assert.ok(!JSON.stringify(incomplete.messages).includes("第2次："));
    verify();
  });

test("a multi-member room can settle one writer and stop another without cross-room publication",
  { timeout: DEFAULT_FIRST_BYTE_TIMEOUT_MS }, async t => {
    const { connect, api, messages, calls, direct, group, dirty, verify } = await fixture(t);
    const viewer = await connect();
    const path = messages(group);
    const posted = await api(path, { text: "分别看一下", requestId: randomUUID() }, 201);
    const prefix = await viewer.changed(group, (_, rows) => rows.length === 2 && rows.every(row => row.text));
    assert.deepEqual(new Set(prefix.liveReplies.map(row => row.runId)), new Set(posted.handoffs.map(row => row.runId)));
    assert.equal(prefix.messages.length, 1);
    assert.deepEqual((await api(messages(direct))).liveReplies, []);
    calls[0].answer("就绪", "stop");
    calls[0].end();
    const partial = await viewer.changed(group, (page, rows) => rows.length === 1 && page.messages.length === 2);
    assert.notEqual(partial.liveReplies[0].runId, partial.messages.at(-1).runId);
    assert.equal(partial.liveReplies[0].runRevision, partial.room.runRevision);
    await api(BOT_ROOMS_API_PREFIX + "/" + group + "/stop", {});
    const stopped = await viewer.changed(group, page => !page.room.busy);
    assert.deepEqual(stopped.liveReplies, []);
    assert.equal(stopped.messages.filter(row => row.role === "bot").length, 1);
    assert.ok(dirty.every(id => id === group));
    assert.equal(calls.length, 2);
    verify();
  });
