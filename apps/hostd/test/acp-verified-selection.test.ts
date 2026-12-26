import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { AcpAssistantRunner } from "../src/acpAssistantRunner.ts";

const old = "previous/model";
const target = "chosen/model";
type Reply = "unchanged" | "empty" | "invalid" | "missing" | "stale-after-ack" | "bare" | "refused-effort" | "empty-effort" | "stale-effort" | "no-effort" | "accepted";

/** A loopback peer using real ACP framing without launching a subprocess. */
async function select(reply: Reply, effort = "high", repeat = false) {
  const calls: string[] = [];
  const writes: [string, string][] = [];
  const spawn = () => {
    const peer = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => peer.emit("spawn"));
    peer.stdin.on("end", () => peer.emit("close"));
    let current = old;
    let applied = "low";
    const config = () => [
      { id: "model", category: "model", type: "select", currentValue: current, options: [old, target] },
      ...(reply === "no-effort" ? [] : [
        { id: "effort", category: "thought_level", type: "select", currentValue: applied, options: ["low", "high"] },
      ]),
    ];
    peer.stdin.on("data", raw => {
      const { id, method, params } = JSON.parse(raw.toString());
      calls.push(method);
      const send = (data: object) => queueMicrotask(() => peer.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n"));
      switch (method) {
        case "initialize": return send({ id, result: { protocolVersion: 1 } });
        case "session/new": return send({ id, result: { sessionId: "sample", configOptions: config() } });
        case "session/set_config_option":
          writes.push([params.configId, params.value]);
          if (reply === "invalid") return send({ id, result: null });
          if (reply === "missing") return send({ id, result: { configOptions: [] } });
          if (reply === "empty" || (reply === "stale-after-ack" && params.configId === "model")) return send({ id, result: {} });
          if (params.configId === "model" && reply !== "unchanged") current = reply === "bare" ? "model" : params.value;
          if (params.configId === "effort") {
            if (reply === "empty-effort") return send({ id, result: {} });
            if (reply === "refused-effort") return send({ id, error: { code: -32602, message: "Unsupported effort" } });
            if (reply !== "stale-effort") applied = params.value;
          }
          return send({ id, result: { configOptions: config() } });
        case "session/prompt":
          send({ method: "session/update", params: { sessionId: "sample", update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" },
          } } });
          return send({ id, result: { stopReason: "end_turn" } });
        default: return send({ id, result: {} });
      }
    });
    return peer as unknown as ChildProcessWithoutNullStreams;
  };
  const runner = new AcpAssistantRunner({ spawn, env: {}, harnesses: [{ id: "demo", command: "in-memory" }] });
  try {
    const run = () => runner.runPromptWithFallback({ sessionKey: "sample", harness: "demo", model: target, effort, prompt: "probe" });
    const result = await run();
    return { result, calls, writes, repeated: repeat ? await run() : undefined };
  } finally {
    await runner.close();
  }
}

test("ACP model/effort readback rejects unchanged, missing, wrong-provider and refused writes before session/prompt", async () => {
  for (const reply of ["unchanged", "invalid", "missing", "stale-after-ack", "bare", "refused-effort", "stale-effort"] as const) {
    const { calls, result } = await select(reply);
    assert.equal(result.ok, false, reply);
    assert.ok(!calls.includes("session/prompt"), reply);
  }
});

test("ACP with readback reports unsupported or rounded effort, never rounds explicit opt-out or persistent", async () => {
  const missing = await select("no-effort");
  assert.equal(missing.result.ok, true);
  assert.match(missing.result.selectionWarning ?? "", /不支持/);
  assert.equal(missing.result.usedEffort, undefined);
  const rounded = await select("accepted", "medium");
  assert.equal(rounded.result.ok, true);
  assert.equal(rounded.result.usedEffort, "high");
  assert.match(rounded.result.selectionWarning ?? "", /调整/);
  for (const effort of ["none", "off", "persistent"]) {
    const { result, calls } = await select("accepted", effort);
    assert.equal(result.ok, false, effort);
    assert.ok(!calls.includes("session/prompt"));
  }
});

test("pure empty ACK remains unverified on a second warm turn without losing the requested provider", async () => {
  for (const reply of ["empty", "empty-effort"] as const) {
    const { result, repeated, calls, writes } = await select(reply, "high", true);
    assert.equal(calls.filter(m => m === "session/new").length, 1);
    assert.equal(writes.filter(([id]) => id === "model").length, 1);
    for (const turn of [result, repeated]) {
      assert.ok(turn?.ok);
      assert.equal(turn.attempted.at(-1)?.model, target);
      assert.equal(turn.usedModel, target);
      assert.equal(turn.usedEffort, undefined);
      assert.match(turn.selectionWarning ?? "", /未回报实际思考等级/);
      if (reply === "empty") assert.match(turn.selectionWarning ?? "", /未回报实际模型/);
    }
  }
});

test("legacy opaque ACK explicitly warns when persistent is clamped; opt-out is never promoted", async () => {
  const { result, writes } = await select("empty", "persistent");
  assert.equal(result.ok, true);
  assert.deepEqual(writes, [["model", target], ["effort", "high"]]);
  assert.match(result.selectionWarning ?? "", /不支持持续模式.*high/);
  assert.equal(result.usedEffort, undefined);
  assert.equal((await select("empty", "off")).result.ok, false);
});
