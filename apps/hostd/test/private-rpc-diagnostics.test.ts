import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Host } from "../src/host.ts";

type RpcCaller = { handleRpc: (input: object, reply: (frame: unknown) => void) => Promise<void> };
async function exercise(method: string, params: object, handler: () => unknown) {
  const diagnostics: unknown[] = [];
  const replies: unknown[] = [];
  const engine: RpcCaller = Object.assign(Object.create(Host.prototype), {
    opts: {}, handlers: { [method]: handler }, activeControlRpcs: 0, activeControlRpcMethods: new Map(),
    who: () => "Owner", note: (...args: unknown[]) => diagnostics.push(args),
  });
  await engine.handleRpc({ type: "rpc", from: "relay", id: randomUUID(), method, params }, f => replies.push(f));
  assert.equal(replies.length, 1);
  assert.equal(diagnostics.length, 1);
  assert.match(JSON.stringify(diagnostics), new RegExp(method.replace(".", "\\.")));
  return { diagnostics, replies };
}

test("OpenCU paste and action chain parameters are absent from host diagnostics even on rejected requests", async () => {
  const text = randomUUID();
  for (const method of ["cu.act", "actionChain.run", "actionChain.probe"]) {
    const params = { tool: "paste", args: { text }, task: text };
    const ok = await exercise(method, params, () => ({ ok: true, task: text }));
    assert.ok(!JSON.stringify(ok.diagnostics).includes(text));
    const failed = await exercise(method, params, () => { throw new Error(text); });
    assert.ok(!JSON.stringify(failed.diagnostics).includes(text));
  }
});

test("both action chain RPCs mask raw and encoded credentials even before the relay sees a host error", async () => {
  const key = randomUUID() + "/+";
  for (const [method, field] of [["actionChain.probe", "apiKey"], ["actionChain.run", "_apiKey"]] as const) {
    const error = "unexpected echo: " + key + " " + encodeURIComponent(key);
    const { diagnostics, replies } = await exercise(method, { [field]: key }, () => { throw new Error(error); });
    const serialized = JSON.stringify({ diagnostics, replies });
    assert.ok(!serialized.includes(key));
    assert.ok(!serialized.includes(encodeURIComponent(key)));
    assert.match(serialized, /internal/);
  }
});
