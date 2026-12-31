import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { type Agent, type ConvEvent, extractRewindTurns } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { peerRef } from "../src/peers.ts";

test("only a submitted envelope binds one session event, separate from human sends and receipts", async (t) => {
  const h = new Host({
    config: { deviceId: "example", name: "example", token: "fixture", server: "http://localhost:9" },
    autoStartUniflo: false,
    log: () => {},
  });
  t.after(() => h.stop());
  const a: Agent = {
    deviceId: "example",
    key: "example/hc:a",
    localId: "a",
    source: "hc",
    harness: "codex",
    status: "idle",
    isShell: false,
    updatedAt: 0,
    programPid: 123,
    sessionKey: "codex:fixture",
  };
  const b: Agent = { ...a, key: "example/hc:b", localId: "b", sessionKey: "codex:other", name: "QA" };
  const writes: string[] = [];
  h.agents = [a, b];
  h.collect = () => h.agents;
  for (const agent of h.agents) {
    h["selfByKey"].set(agent.key, agent);
    h["selfByLocal"].set(agent.localId, agent);
    h.hc.terminals.set(agent.localId, {
      address: agent.localId,
      foreground: { pid: 123, name: "codex" },
      status: { state: "idle", app: "codex" },
    } as never);
  }
  h.hc.send = async (_id, text) => {
    writes.push(text);
  };
  h.hc.list = async () => {};
  const id = randomUUID(),
    from = peerRef(b),
    to = peerRef(a),
    text = "Check the preview";
  const handlers = h["handlers"];
  await handlers["agent.peerMessage"]({ id, from, to, text }, "example");
  const raw = writes[0]!;
  assert.equal(raw.split(id).length, 2);
  assert.deepEqual(JSON.parse(raw), {
    type: "peer_message",
    id,
    from: b.key,
    text,
    replyVia: "atma agents reply <id> <text>",
  });
  const event: ConvEvent = { id: "first", kind: "user_message", ts: 1, session: a.sessionKey!, text: raw };
  const page = [event, { ...event, id: "paste" }, { ...event, id: "human", text }];
  Object.assign(h.uniflo, { events: async () => ({ events: page, more: false, nextBefore: null }) });
  const fetch = async () => (await handlers["session.events"]({ agent: a.key }, "viewer")).events;
  const rows = await fetch();
  assert.equal(rows[0]?.kind, "system");
  assert.equal(rows[0]?.kind === "system" && rows[0].peer?.sender.agent, b.key);
  assert.deepEqual(
    extractRewindTurns(rows).map((x) => x.eventId),
    ["paste", "human"],
  );
  assert.deepEqual(await fetch(), rows);
  assert.equal(event.kind, "user_message");
  await handlers["agent.operatorMessage"]({ target: from, text: "reviewed" }, "viewer");
  assert.equal(writes[1], "reviewed");
  assert.deepEqual(h["peerInbox"].lookup(id, to), from);
  b.programPid = 124;
  await assert.rejects(handlers["agent.operatorMessage"]({ target: from, text: "stale" }, "viewer"));
  assert.equal(writes.length, 2);
});
