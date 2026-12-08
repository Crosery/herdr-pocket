import { test } from "node:test";
import assert from "node:assert/strict";
import { Host } from "../src/host.ts";
import type { Agent, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { peerRef } from "../src/peers.ts";
import { randomUUID } from "node:crypto";

function fixture(id: string, readOnly = false) {
  const h = new Host({
    config: { deviceId: id, name: id, token: "fixture", server: "http://localhost:9" },
    readOnly,
    autoStartUniflo: false,
    log: () => {},
  });
  const a: Agent = {
    deviceId: id,
    key: id + "/hc:pane",
    localId: "pane",
    source: "hc",
    harness: "claude",
    status: "idle",
    isShell: false,
    updatedAt: 0,
    programPid: 123,
    sessionKey: "claude:fixture",
  };
  const writes: string[] = [];
  h.agents = [a];
  h["selfByKey"].set(a.key, a);
  h["selfByLocal"].set(a.localId, a);
  h.hc.terminals.set(a.localId, {
    address: a.localId,
    foreground: { pid: 123, name: "claude" },
    status: { state: "idle", app: "claude" },
  } as never);
  h.hc.send = async (_id, text) => {
    writes.push(text);
  };
  h.hc.list = async () => {};
  h.hc.keys = async () => assert.fail("no real keys");
  h.collect = () => h.agents;
  return { h, a, writes };
}
test("two fake hosts: discovery, busy interrupt, targeted envelope and correlated reply through RPC", async () => {
  const A = fixture("sender"),
    B = fixture("recipient");
  try {
    A.h.remoteAgents.set(B.a.deviceId, [B.a]);
    B.h.remoteAgents.set(A.a.deviceId, [A.a]);
    const route = (sender: Host, receiver: Host) => {
      sender.call = (async (to: string, method: string, params: RpcParams<"agent.peerMessage">) => {
        assert.equal(to, receiver.deviceId);
        assert.equal(method, "agent.peerMessage");
        let result: unknown;
        await receiver["handleRpc"]({ type: "rpc", id: "fixture", from: sender.deviceId, method, params }, (reply) => {
          assert.equal(reply.type, "rpc_result");
          if (reply.type === "rpc_result") {
            if (reply.error) throw Error(reply.error.message);
            result = reply.result;
          }
        });
        return result;
      }) as Host["call"];
    };
    route(A.h, B.h);
    route(B.h, A.h);
    B.a.status = "working";
    let interrupted = 0;
    B.h.hc.interrupt = async () => {
      interrupted++;
      B.a.status = "idle";
      return "stopped";
    };
    const hint = { terminal: "pane" };
    const r = await A.h.peerControl({
      action: "tell",
      hint,
      target: B.a.key,
      text: "Check the fixture.",
      interrupt: true,
    });
    assert.ok("id" in r);
    assert.equal(interrupted, 1);
    assert.equal(B.writes.length, 1);
    const received = JSON.parse(B.writes[0]!);
    assert.equal(received.from, A.a.key);
    assert.equal(received.id, r.id);
    assert.deepEqual(await A.h.peerControl({ action: "status", hint, id: r.id }), { reply: null });
    await B.h.peerControl({ action: "reply", hint, id: r.id, text: "Fixture checked." });
    assert.deepEqual(await A.h.peerControl({ action: "status", hint, id: r.id }), { reply: "Fixture checked." });
    await assert.rejects(B.h.peerControl({ action: "reply", hint, id: r.id, text: "duplicate" }));
  } finally {
    A.h.stop();
    B.h.stop();
  }
});

test("forged device, protected prompt and stale foreground never receive an envelope", async () => {
  const A = fixture("sender"),
    B = fixture("recipient");
  try {
    const msg = () => ({ from: peerRef(A.a), to: peerRef(B.a), id: randomUUID(), text: "fixture" });
    B.h.remoteAgents.set(A.a.deviceId, [A.a]);
    const dispatch = (p: ReturnType<typeof msg>, from = "sender") => B.h["handlers"]["agent.peerMessage"](p, from);
    await assert.rejects(dispatch(msg(), "other"));
    B.a.status = "blocked";
    await assert.rejects(dispatch(msg()));
    B.a.status = "idle";
    B.a.programPid = 456;
    await assert.rejects(dispatch(msg()));
    assert.equal(B.writes.length, 0);
  } finally {
    A.h.stop();
    B.h.stop();
  }
});
test("model picker herd shares reads and a screen observation reaches RPC and agent snapshots", async () => {
  const { h, a } = fixture("local");
  try {
    a.model = "old";
    a.sessionKey = undefined;
    h["observedModels"].project(a);
    h.collect = () => [h["observedModels"].project(a)];
    let samples = 0;
    h.hc.snapshotText = async () => {
      samples++;
      return "Claude Opus 5.5 · high effort";
    };
    const query = () => h["handlers"]["agent.models"]({ agent: a.key }, "client");
    const answers: RpcResult<"agent.models">[] = await Promise.all(Array.from({ length: 512 }, query));
    assert.equal(samples, 1);
    assert.ok(answers.every((r) => r.currentModel === h.agents[0]?.model));
    assert.notEqual(answers[0]?.currentModel, "old");
  } finally {
    h.stop();
  }
});

test("ChatUI typed /model and picker use the same agent.setModel path, without mutating a real terminal", async () => {
  const { h, a, writes } = fixture("self");
  try {
    a.harness = "gemini";
    let params: RpcParams<"agent.setModel"> | undefined;
    h["handlers"]["agent.setModel"] = async (p) => {
      params = p;
      return { ok: true, application: "submitted", note: "submitted" };
    };
    const r = await h["handlers"]["terminal.send"]({ agent: a.key, text: "/model set provider/model" }, "viewer");
    assert.deepEqual(params, { agent: a.key, modelId: "provider/model" });
    assert.equal(r.commandCapture?.output, "submitted");
    assert.deepEqual(writes, []);
  } finally {
    h.stop();
  }
});
