import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  ACTION_CHAIN_API_TIMEOUT_MS, ACTION_CHAIN_PROBE_BUDGET_MS, ACTION_CHAIN_PROBE_TRANSIT_MS,
  type ActionChainProbeParams, type ActionChainProbeResult, type Device,
} from "@herdr-pocket/protocol";
import { ActionChainProbeCoordinator } from "../src/assistant/actionChainProbe.ts";
import { hasFastDecisionRoute, prioritizeDesktopChain } from "../src/assistant/actionChainRoute.ts";
import { AdaptiveStrategyTracker } from "../src/assistant/adaptiveStrategy.ts";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";

const backend = { provider: "openai_json", baseUrl: "https://decision.example.com/v1", model: "decision" } as const;
const host: Device = { id: randomUUID(), name: "测试电脑", kind: "host", online: true, createdAt: Date.now(), lastSeenAt: Date.now() };
const success = { ok: true, provider: backend.provider, latencyMs: 0 };
test("default probe fits a subsecond deadline; concurrent callers share work but never a different host, budget, model or key", async () => {
  const coordinator = new ActionChainProbeCoordinator();
  let now = 0;
  const calls: number[] = [];
  const key = randomUUID();
  const probe = async (p: ActionChainProbeParams, deadline: number) => {
    assert.equal(deadline, p.timeoutMs! + ACTION_CHAIN_PROBE_TRANSIT_MS);
    calls.push(deadline);
    return { ...success, detail: p.apiKey };
  };
  const run = (patch: Partial<ActionChainProbeParams> = {}, device = host) =>
    coordinator.run(device, { apiKey: key, backend, ...patch }, probe, () => now);
  const results = await Promise.all([run(), run(), run()]);
  assert.deepEqual(calls, [ACTION_CHAIN_PROBE_BUDGET_MS + ACTION_CHAIN_PROBE_TRANSIT_MS]);
  assert.ok(calls[0]! < 1_000, "default user interaction must return in less than one second");
  assert.ok(!JSON.stringify(results).includes(key));
  results[0]!.ok = false;
  assert.equal((await run()).ok, true);
  assert.equal(calls.length, 1);
  now += ACTION_CHAIN_API_TIMEOUT_MS;
  await Promise.all([run(), run({ apiKey: randomUUID() }), run({ backend: { ...backend, model: "visual" } }),
    run({ timeoutMs: ACTION_CHAIN_API_TIMEOUT_MS }), run({}, { ...host, id: randomUUID() })]);
  assert.equal(calls.length, 6);
});

test("an RPC success with a failed decision, a transport error and a host-local key cannot populate a success cache", async () => {
  const coordinator = new ActionChainProbeCoordinator();
  const key = randomUUID();
  const run = (probe: () => Promise<ActionChainProbeResult>, apiKey?: string) => coordinator.run(host, { backend, apiKey }, probe);
  assert.equal((await run(async () => ({ ...success, ok: false }), key)).ok, false);
  const fail = await run(async () => { throw new Error(key); }, key);
  assert.equal(fail.ok, false);
  assert.ok(!JSON.stringify(fail).includes(key));
  assert.equal((await run(async () => success, key)).ok, true);
  await run(async () => success);
  assert.equal((await run(async () => ({ ...success, ok: false }))).ok, false);
});

test("inherited probe and action use the same selected host and backend, never a viewer-supplied destination", async t => {
  const store = new Store(":memory:");
  const key = randomUUID();
  const calls: string[] = [];
  let hasKey = false;
  const assistant = new Assistant({
    store, confirm: "never",
    host: { devices: () => [host], agents: () => [], toViewers() {}, log() {},
      call: (async (id, method, params) => {
        assert.equal(id, host.id);
        const payload = params as Record<string, unknown>;
        assert.deepEqual(payload.backend, backend);
        assert.ok((payload.apiKey ?? payload._apiKey) === key);
        calls.push(method);
        return method === "actionChain.probe" ? success : { status: "done", summary: "完成", elapsedMs: 0, stepsExecuted: 0 };
      }) as AssistantHost["call"],
    },
    actionChainSecrets: {
      getKey: () => ({ hasKey }), setKey() {},
      resolveAssistantBackend: () => ({ apiKey: key, backend, effectiveProviderLabel: "示例" }),
    },
  });
  t.after(() => { assistant.close(); store.close(); });
  assert.equal((await assistant.probeActionChainBackend({ backend: null })).ok, false);
  store.putSetting("assistant.action_chain_enabled", true);
  assert.equal((await assistant.probeActionChainBackend({ backend: null, deviceId: randomUUID() })).ok, false);
  assert.equal((await assistant.probeActionChainBackend({ backend: null, deviceId: host.id })).ok, true);
  const tool = assistant as unknown as { tool(name: string, input: object, turn: object): Promise<unknown> };
  await tool.tool("run_action_chain", { goal: "在本机查看计算器", target: { mode: "desktop", appName: "计算器" } },
    { occasion: "text", userQuery: "在本机查看计算器", sourceDevice: { clientKind: "desktop", localHostId: host.id } });
  hasKey = true;
  assert.equal((await assistant.probeActionChainBackend({ backend: null, deviceId: host.id })).ok, false);
  assert.deepEqual(calls, ["actionChain.probe", "actionChain.run"]);
});

test("only a usable fast or visual route is prioritized, with a single setup nudge and no retry after handoff", () => {
  const tools = ["computer_act", "run_action_chain"].map(name => ({ name, description: name, input_schema: {} }));
  assert.equal(hasFastDecisionRoute(), false);
  assert.equal(hasFastDecisionRoute(backend), false);
  assert.equal(hasFastDecisionRoute({ provider: "mock", supportsImages: true }), false);
  assert.equal(hasFastDecisionRoute({ ...backend, supportsImages: true }), true);
  assert.equal(hasFastDecisionRoute({ provider: "gemini_decisions" }), true);
  assert.equal(prioritizeDesktopChain(tools, false), tools);
  assert.equal(prioritizeDesktopChain(tools.slice(0, 1), true)[0], tools[0]);
  assert.match(prioritizeDesktopChain(tools, true)[0]!.description, /优先调用 run_action_chain/);
  assert.equal(tools[0]!.description, "computer_act");
  const setup = { name: "computer_act", input: { tool: "get_app_state" }, out: "sessionId=demo ok=true platform=macos mode=background ownership=agentWorking", isError: false };
  const create = (preferDesktopChain: boolean) => new AdaptiveStrategyTracker({ preferDesktopChain, availableTools: tools.map(t => t.name) });
  const observe = (tracker: AdaptiveStrategyTracker, call = setup) => tracker.observeRound({ round: 0, calls: [call], oscillating: false }).nudges.join("");
  const active = create(true);
  assert.match(observe(active), /run_action_chain/);
  assert.doesNotMatch(observe(active), /run_action_chain/);
  assert.doesNotMatch(observe(create(false)), /run_action_chain/);
  assert.doesNotMatch(observe(create(true), { ...setup, out: setup.out + " consentPending" }), /run_action_chain/);
  const handoff = create(true);
  observe(handoff, { ...setup, name: "run_action_chain", out: "[HANDOFF_RECOMMENDED]" });
  assert.doesNotMatch(observe(handoff), /run_action_chain/);
});
