import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Agent, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { peerRef } from "../src/peers.ts";

function makeFixture(deviceId: string, opts?: { harness?: string; status?: Agent["status"] }) {
  const writes: string[] = [];
  const keyCalls: Array<{ id: string; keys: string[] }> = [];
  const agent: Agent = {
    key: `${deviceId}/hc:pane`,
    deviceId,
    source: "hc",
    localId: "pane",
    name: `${deviceId}-agent`,
    harness: opts?.harness ?? "omp",
    status: opts?.status ?? "idle",
    where: "herdr手机端",
    title: `${deviceId} worker`,
    cwd: "/tmp/pocket",
    isShell: false,
    programPid: deviceId === "sender" ? 101 : 202,
    sessionKey: `${opts?.harness ?? "omp"}:${deviceId}-session`,
    updatedAt: 1,
  };
  const h = new Host({
    config: { server: "http://127.0.0.1:1", token: "t", deviceId, name: deviceId, autoResume: false },
    log: () => {},
  });

  h.agents = [agent];
  h.hc.terminals.set("pane", {
    address: "pane",
    name: agent.name,
    title: agent.title,
    cwd: agent.cwd,
    foreground: { pid: agent.programPid!, name: agent.harness },
    status: agent.status,
  } as never);
  h.hc.send = async (_id, text) => {
    writes.push(text);
  };
  h.hc.keys = async (id, keys) => {
    keyCalls.push({ id, keys: [...keys] });
  };
  h.hc.snapshotText = async () => "";
  return { h, a: agent, writes, keyCalls };
}

function wireHosts(from: Host, to: Host) {
  from.call = (async (targetDevice: string, method: string, params: RpcParams<"agent.peerMessage">) => {
    assert.equal(targetDevice, to.deviceId);
    let result: unknown;
    await to["handleRpc"](
      { type: "rpc", id: randomUUID(), from: from.deviceId, method: method as never, params },
      (reply) => {
        if (reply.type === "rpc_result") {
          if (reply.error) throw new Error(reply.error.message);
          result = reply.result;
        }
      },
    );
    return result;
  }) as Host["call"];
}

describe("HRP peer.reply live delivery back to original sender (zero silent dropped replies)", () => {
  test("hrp agents reply both records receipt AND delivers peer_reply envelope into sender's live terminal", async () => {
    const sender = makeFixture("sender", { harness: "omp", status: "idle" });
    const worker = makeFixture("worker", { harness: "codex", status: "idle" });
    try {
      sender.h.remoteAgents.set(worker.a.deviceId, [worker.a]);
      worker.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wireHosts(sender.h, worker.h);
      wireHosts(worker.h, sender.h);

      const hint = { terminal: "pane" };
      const tellRes = (await sender.h.peerControl({
        action: "tell",
        hint,
        target: worker.a.key,
        text: "Report your worktree status.",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(tellRes.ok, true);
      assert.equal(worker.writes.length, 1);
      assert.equal(sender.writes.length, 0);

      const replyRes = (await worker.h.peerControl({
        action: "reply",
        hint,
        id: tellRes.id,
        text: "Worktree clean, ready to take OpenCU slice.",
      })) as RpcResult<"agent.peerMessage">;

      assert.equal(replyRes.ok, true);
      assert.equal(replyRes.delivery, "reply_received");

      // Receipt still holds exact reply text
      assert.deepEqual(await sender.h.peerControl({ action: "status", hint, id: tellRes.id }), {
        reply: "Worktree clean, ready to take OpenCU slice.",
      });

      // CRITICAL FIX: original sender MUST actually receive the peer_reply envelope in its live terminal!
      assert.equal(sender.writes.length, 1, "original sender must receive peer_reply pushed to its terminal");
      const pushed = JSON.parse(sender.writes[0]!);
      assert.equal(pushed.type, "peer_reply");
      assert.equal(pushed.replyTo, tellRes.id);
      assert.equal(pushed.from, worker.a.key);
      assert.equal(pushed.text, "Worktree clean, ready to take OpenCU slice.");
      assert.match(String(pushed.note), /do NOT call atma agents reply/i);
    } finally {
      sender.h.stop();
      worker.h.stop();
    }
  });

  test("if original sender is blocked on a prompt, reply still succeeds in receipt without failing", async () => {
    const sender = makeFixture("sender", { harness: "omp", status: "idle" });
    const worker = makeFixture("worker", { harness: "codex", status: "idle" });
    try {
      sender.h.remoteAgents.set(worker.a.deviceId, [worker.a]);
      worker.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wireHosts(sender.h, worker.h);
      wireHosts(worker.h, sender.h);

      const hint = { terminal: "pane" };
      const tellRes = (await sender.h.peerControl({
        action: "tell",
        hint,
        target: worker.a.key,
        text: "Ping",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      // Sender enters blocked state before reply arrives
      sender.a.status = "blocked";

      const replyRes = (await worker.h.peerControl({
        action: "reply",
        hint,
        id: tellRes.id,
        text: "Pong while blocked",
      })) as RpcResult<"agent.peerMessage">;

      assert.equal(replyRes.ok, true);
      assert.equal(replyRes.delivery, "reply_received");
      assert.equal(sender.writes.length, 0, "blocked sender terminal must not be injected");
      assert.deepEqual(await sender.h.peerControl({ action: "status", hint, id: tellRes.id }), {
        reply: "Pong while blocked",
      });
    } finally {
      sender.h.stop();
      worker.h.stop();
    }
  });

  test("peerRef matches original sender when reply arrives while sender is working (native_active push)", async () => {
    const sender = makeFixture("sender", { harness: "omp", status: "working" });
    const worker = makeFixture("worker", { harness: "codex", status: "idle" });
    try {
      sender.h.remoteAgents.set(worker.a.deviceId, [worker.a]);
      worker.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wireHosts(sender.h, worker.h);
      wireHosts(worker.h, sender.h);

      const hint = { terminal: "pane" };
      const tellRes = (await sender.h.peerControl({
        action: "tell",
        hint,
        target: worker.a.key,
        text: "Ping while working",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      const replyRes = (await worker.h.peerControl({
        action: "reply",
        hint,
        id: tellRes.id,
        text: "Delivered mid-turn!",
      })) as RpcResult<"agent.peerMessage">;

      assert.equal(replyRes.delivery, "reply_received");
      assert.equal(sender.writes.length, 1);
      const env = JSON.parse(sender.writes[0]!);
      assert.equal(env.type, "peer_reply");
      assert.equal(env.from, peerRef(worker.a).agent);
      assert.equal(env.text, "Delivered mid-turn!");
    } finally {
      sender.h.stop();
      worker.h.stop();
    }
  });
});
