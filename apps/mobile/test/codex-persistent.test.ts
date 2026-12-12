import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, AgentModelsResult, RpcResult } from "../../../packages/protocol/src/index.ts";
const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
type Context = { parentURL?: string };

const protocol = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const store = 'export const useSettings={getState:()=>({server:"mock://demo"})},useLive={setState(){}};';
const hook = registerHooks({
  resolve(id: string, ctx: Context, next: (id: string, ctx: Context) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocol, ctx);
    if (ctx.parentURL?.endsWith("/lib/mock.ts") && (id === "./store" || id === "./ansi")) {
      const code = id === "./store" ? store : "export const isWide=()=>false;";
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) };
    }
    return next(id, ctx);
  },
});
const { mockLink } = await import("../src/lib/mock.ts");
hook.deregister();

test("mobile demo reads back persistent only for the selected Codex model, including round trips", async () => {
  const link = mockLink();
  try {
    const list = (await link.call("", "agents.list", {}, 0)) as { agents: Agent[] };
    const a = list.agents.find((a) => a.harness === "codex" && a.status === "idle")!;
    const read = async () =>
      (await link.call(a.deviceId, "agent.models", { agent: a.key }, 0)) as AgentModelsResult;
    const set = async (params: { modelId?: string; thinkingLevel?: string }) =>
      (await link.call(
        a.deviceId,
        "agent.setModel",
        { agent: a.key, ...params },
        0,
      )) as RpcResult<"agent.setModel">;
    const supported = (await read()).models.find((m) => m.thinkingLevels?.includes("persistent"));
    assert.ok(supported);
    await set({ modelId: supported.id });
    assert.equal((await set({ thinkingLevel: "persistent" })).application, "observed");
    assert.equal((await read()).currentThinking, "persistent");
    await set({ modelId: "gpt-6.2-astra" });
    assert.ok(!(await read()).thinkingLevels?.includes("persistent"));
    const rejection = await set({ thinkingLevel: "persistent" }).catch((error: unknown) => error);
    assert.ok(rejection instanceof Error && rejection.message.includes("不支持"));
    await set({ modelId: supported.id });
    assert.ok((await read()).currentThinking !== "persistent");
  } finally {
    link.close();
  }
});

test("the first composer viewport fits the full model and two-character effort controls before send", async () => {
  const { computeComposerBarMetrics } = await import("../src/lib/layoutMetrics.ts");
  for (let width = 320; width <= 1024; width++)
    for (const scale of [0.85, 1, 1.3, 1.6]) {
      const m = computeComposerBarMetrics(width, scale);
      const compactEffort = 2 * m.pillPadX + 14 + 4 + 2 + Math.ceil(2 * 11.5 * Math.max(1, scale));
      const used = 2 * m.iconBtnSize + 4 * m.itemGap + m.modelMaxW + compactEffort + m.sendWidth;
      assert.ok(used <= m.innerCardWidth, `${width} @ ${scale}: needed ${used}, only ${m.innerCardWidth}`);
      assert.ok(m.thinkingMaxW >= compactEffort);
    }
});

test("mobile rejects reverse-order persistent on Fast and keeps the existing queued switch", async () => {
  const mocks: Record<string, string> = {
    "react-native": "export const AppState={};",
    "./store":
      "export const useLive={},usePending={},safeAsyncStorage={getItem:async()=>null,setItem:async()=>{}};",
    "./outbox": "export const forgetAllForAgent=()=>{},sendOut=()=>{},useCapturedCommands={};",
    "./relay": "export const call=()=>{};",
    "./mobileChatDedup": "export const markMobilePendingDelivery=()=>{};",
  };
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
  try {
    const queue = await import("../src/lib/chatQueue.ts");
    const agent = { key: "demo/hc:t2", harness: "codex", deviceId: "demo", model: "gpt-6.3-astra" };
    const fast = { modelId: `${agent.model}-fast` };
    const persistent = { thinkingLevel: "persistent" };
    queue.scheduleMobilePendingSwitch(agent, persistent);
    const pending = queue.scheduleMobilePendingSwitch(agent, fast);
    assert.equal(pending?.thinkingLevel, undefined);
    assert.equal(queue.scheduleMobilePendingSwitch(agent, persistent), null);
    assert.deepEqual(queue.useMobileQueue.getState().pendingSwitchByAgent[agent.key], pending);
    assert.equal(queue.scheduleMobilePendingSwitch(agent, { thinkingLevel: "high" })?.modelId, fast.modelId);
    queue.cancelMobilePendingSwitch(agent.key);
  } finally {
    hooks.deregister();
  }
});

test("mobile selects just one exact Codex row and never remaps a bare observation to a previous provider", async () => {
  const hooks = registerHooks({
    resolve(id: string, ctx: Context, next: (id: string, ctx: Context) => { url: string }) {
      return next(id === "@herdr-pocket/protocol" ? protocol : id, ctx);
    },
  });
  try {
    const { isEquivalentMobileModel, mergeFetchedModelDataWithGuard } = await import(
      "../src/lib/mobileModelSelection.ts"
    );
    const bare = "gpt-6.3-astra";
    const scoped = `demo/${bare}`;
    const rows = [bare, scoped, `other/${bare}`, `${scoped}-fast`];
    const model = (currentModel: string): AgentModelsResult => ({
      currentModel,
      harness: "codex",
      canSwitch: true,
      models: rows.map((id) => ({ id, label: id, source: "catalog" })),
    });
    for (const selected of rows) {
      assert.deepEqual(
        rows.filter((row) => isEquivalentMobileModel(row, selected, true)),
        [selected],
      );
      for (const previous of rows) {
        const fresh = mergeFetchedModelDataWithGuard(model(previous), model(selected), null, "codex", false);
        assert.equal(fresh.currentModel, selected);
      }
    }
    assert.equal(isEquivalentMobileModel(bare, scoped), true);
  } finally {
    hooks.deregister();
  }
});
