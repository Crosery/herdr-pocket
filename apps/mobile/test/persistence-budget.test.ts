import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import type { MobileQueuedPrompt } from "../src/lib/chatQueue.ts";
import type { PendingSend } from "../src/lib/store.ts";

const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
const protocol = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const mocks: Record<string, string> = {
  "@react-native-async-storage/async-storage": "export default {async getItem(){return null},async setItem(){}}",
  "react-native": "export const AppState={}",
  "./relay": "export function call(){throw Error('unexpected RPC')}",
  "./outbox": "export const useCapturedCommands={},forgetAllForAgent=()=>{},sendOut=()=>{throw Error('unexpected send')}",
};
type Context = { parentURL?: string };
const hooks = registerHooks({
  resolve(id: string, ctx: Context, next: (id: string, ctx: Context) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocol, ctx);
    if (ctx.parentURL?.includes("/apps/mobile/src/lib/")) {
      if (mocks[id]) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(mocks[id]!)}` };
      if (id.startsWith("./") && !id.endsWith(".ts")) return next(`${id}.ts`, ctx);
    }
    return next(id, ctx);
  },
});
const { usePending, useLive, findAgent } = await import("../src/lib/store.ts");
const { useMobileQueue } = await import("../src/lib/chatQueue.ts");
hooks.deregister();

const limit = 1_500_000;
const pending = (byAgent: Record<string, PendingSend[]>) =>
  (usePending.persist.getOptions().partialize!({ ...usePending.getState(), byAgent }) as { byAgent: typeof byAgent }).byAgent;
const queue = (byAgent: Record<string, MobileQueuedPrompt[]>) =>
  (useMobileQueue.persist.getOptions().partialize!({ ...useMobileQueue.getState(), byAgent }) as { byAgent: typeof byAgent }).byAgent;
const send = (id: string, ts: number, text = ""): PendingSend => ({ id, ts, text, state: "queued" });
const prompt = (id: string, createdAt: number, data: string): MobileQueuedPrompt => ({
  id, agentKey: "agent", deviceId: "demo", createdAt, text: "",
  pictures: [{ id, data, name: "sample.jpg", mime: "image/jpeg", bytes: data.length, width: 320, height: 240 }],
});

// Count serialized code units instead of asserting a runtime on a particular CPU.
function measureSerialized<T>(input: T, compact: (value: T) => T): T {
  const original = JSON.stringify;
  const before = original(input);
  let units = 0;
  JSON.stringify = new Proxy(original, {
    apply(target, self, args) {
      const result = Reflect.apply(target, self, args);
      units += result?.length ?? 0;
      return result;
    },
  });
  try {
    const out = compact(input);
    assert.equal(original(input), before);
    assert.ok(units <= before.length * 4, `serialized ${units} code units for ${before.length} input units`);
    return out;
  } finally {
    JSON.stringify = original;
  }
}

test("queue and pending drop the oldest pictures without serializing the full state for each eviction", () => {
  const payload = "A".repeat(160_000);
  const items = Array.from({ length: 20 }, (_, i) => prompt(String(i), i, payload));
  const queued = measureSerialized({ agent: items }, queue).agent!;
  const sends = items.map(x => ({ ...send(x.id, x.createdAt, "sent text"), pictures: [payload] }));
  const kept = measureSerialized({ agent: sends }, pending).agent!;
  assert.equal(queued.length, 20);
  assert.equal(kept.length, 20);
  for (let i = 0; i < 20; i++) {
    assert.equal(queued[i]!.pictures.length, i < 11 ? 0 : 1);
    assert.equal(queued[i]!.text, i < 11 ? "（原附带图片体积过大未持久化，请补充后发送）" : "");
    assert.equal("pictures" in kept[i]!, i >= 11);
    assert.equal(kept[i]!.text, "sent text");
  }
});

test("pending counts escaped keys, quotes, surrogate pairs, unpaired surrogates and the exact wrapper", () => {
  const key = 'a"\n\\中';
  const item = { ...send("id", 0, '𠮷\ud800"\n'), pictures: ["pic"] };
  const data = { [key]: [item] };
  item.text += "中".repeat(limit - JSON.stringify({ byAgent: data }).length);
  assert.equal(JSON.stringify({ byAgent: data }).length, limit);
  assert.deepEqual(pending(data), data);
  item.text += "x";
  assert.deepEqual(pending(data), { [key]: [send(item.id, item.ts, item.text)] });
});

test("text-only pressure respects ties by host enumeration and trims queue heads, not globally sorted rows", () => {
  const text = "A".repeat(600_000);
  const a = [send("first", 2, text), send("second", 1, text)];
  const b = [send("third", 2, text), send("fourth", 3, text)];
  assert.deepEqual(pending({ a, b }), { b });
  const longQueue = Array.from({ length: 80 }, (_, i) => ({ ...prompt(String(i), i, ""), text: "x".repeat(50_000), pictures: [] }));
  assert.deepEqual(measureSerialized({ agent: longQueue }, queue), { agent: longQueue.slice(-29) });
});

test("agent lookups index a snapshot once, keep the first duplicate and switch immediately to the new snapshot", () => {
  let reads = 0;
  const first = { get key() { reads++; return "shared"; } } as Agent;
  const second = { key: "shared" } as Agent;
  const original = useLive.getState().agents;
  try {
    useLive.setState({ agents: { first: [first], second: [second] } });
    for (let i = 0; i < 50; i++) {
      assert.equal(findAgent("shared"), first);
      assert.equal(findAgent("absent"), undefined);
    }
    useLive.setState({ agents: { second: [second] } });
    assert.equal(findAgent("shared"), second);
    useLive.setState({ agents: {} });
    assert.equal(findAgent("shared"), undefined);
    assert.ok(reads <= 2, `re-read a snapshot key ${reads} times`);
  } finally {
    useLive.setState({ agents: original });
  }
});
