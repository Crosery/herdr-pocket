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

test('mobile demo persists a non-Codex receipt and publishes the same model and effort', async () => {
  const link = mockLink();
  try {
    const list = async () => (await link.call('', 'agents.list', {}, 0) as { agents: Agent[] }).agents;
    const a = (await list()).find(x => !x.isShell && x.harness !== 'codex' && !x.exitedToShell)!;
    assert.ok(a);
    const change = { agent: a.key, modelId: 'claude-sonnet-5', thinkingLevel: 'low' };
    const receipt = await link.call(a.deviceId, 'agent.setModel', change, 0) as RpcResult<'agent.setModel'>;
    assert.equal(receipt.application, 'observed');
    const read = await link.call(a.deviceId, 'agent.models', { agent: a.key }, 0) as AgentModelsResult;
    assert.equal(read.currentModel, change.modelId);
    assert.equal(read.currentThinking, change.thinkingLevel);
    assert.equal((await list()).find(x => x.key === a.key)?.thinkingLevel, 'low');
    const rejection = await link.call(a.deviceId, 'agent.setModel', { ...change, agent: 'unknown' }, 0).catch((e: unknown) => e);
    assert.ok(rejection instanceof Error);
  } finally { link.close(); }
});
