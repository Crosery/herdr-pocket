import test from "node:test";
import assert from "node:assert/strict";
const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
const protocol = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const mocks: Record<string, string> = {
  "react-native": "export const AppState={addEventListener(){}};",
  "./store":
    "export const useLive={getState:()=>globalThis.qLive,subscribe:fn=>{globalThis.qTick=fn}},usePending={},safeAsyncStorage={getItem:async()=>null,setItem:async()=>{}};",
  "./outbox":
    "export const forgetAllForAgent=()=>{},sendOut=()=>{throw Error('unexpected prompt')},useCapturedCommands={};",
  "./relay": "export const call=(...args)=>globalThis.qCall(...args);",
  "./mobileChatDedup": "export const markMobilePendingDelivery=()=>{};",
};
type Context = { parentURL?: string };
const hooks = registerHooks({
  resolve(id: string, ctx: Context, next: (id: string, ctx: Context) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocol, ctx);
    if (ctx.parentURL?.endsWith("/lib/chatQueue.ts")) {
      if (id === "./sessionReset") return next("./sessionReset.ts", ctx);
      if (mocks[id]) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(mocks[id]) };
    }
    return next(id, ctx);
  },
});
const queue = await import("../src/lib/chatQueue.ts");
hooks.deregister();

test("mobile waits for idle, retains dependent messages on rejection, and never retries a write on a live tick", async () => {
  const agent = {
    key: "demo/hc:t1",
    deviceId: "demo",
    harness: "codex",
    status: "working",
    model: "demo/gpt-6.3-astra",
    sessionKey: "codex:fixture",
    programPid: 8,
  };
  const calls: string[] = [];
  Object.assign(globalThis, {
    qTick: () => {},
    qLive: { agents: { demo: [agent] }, devices: { demo: { online: true } } },
    qCall: async (_host: string, method: string) => {
      calls.push(method);
      if (method === "agent.setModel") throw Error("offline");
      return {};
    },
  });
  queue.scheduleMobilePendingSwitch(agent, { thinkingLevel: "low" });
  queue.scheduleMobilePendingSwitch(agent, { thinkingLevel: "persistent" });
  queue.enqueueMobilePrompt(agent, "keep");
  queue.runDrainTick();
  assert.deepEqual(calls, []);
  agent.status = "idle";
  queue.runDrainTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  queue.runDrainTick();
  const current = queue.useMobileQueue.getState();
  assert.deepEqual(calls, ["agent.setModel", "agent.models"]);
  assert.equal(current.pendingSwitchByAgent[agent.key]?.failure, "offline");
  assert.equal(current.pendingSwitchByAgent[agent.key]?.thinkingLevel, "persistent");
  assert.equal(current.byAgent[agent.key]?.[0]?.text, "keep");
});

test("mobile discards late receipts after a thread replacement and holds new chat text", async () => {
  const agent = {
    key: "demo/hc:t2",
    deviceId: "demo",
    harness: "codex",
    status: "idle",
    model: "demo/gpt-6.3-astra",
    sessionKey: "codex:first",
    programPid: 8,
  };
  let finish!: () => void;
  const calls: string[] = [];
  const fixture = Object.assign(globalThis, {
    qLive: { agents: { demo: [agent] }, devices: { demo: { online: true } } },
    qCall: async (_host: string, method: string) => {
      calls.push(method);
      return new Promise((resolve) => {
        finish = () =>
          resolve({ ok: true, application: "observed", currentThinking: "persistent", currentModel: agent.model });
      });
    },
  });
  queue.scheduleMobilePendingSwitch(agent, { thinkingLevel: "persistent" });
  queue.runDrainTick();
  queue.enqueueMobilePrompt(agent, "keep until confirmed");
  fixture.qLive.agents.demo = [{ ...agent, sessionKey: "codex:new" }];
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(queue.useMobileQueue.getState().pendingSwitchByAgent[agent.key]?.failure?.includes("会话"));
  queue.cancelMobilePendingSwitch(agent.key);
  queue.runDrainTick();
  assert.equal(queue.useMobileQueue.getState().byAgent[agent.key]?.[0]?.text, "keep until confirmed");
  assert.deepEqual(calls, ["agent.setModel"]);
});
