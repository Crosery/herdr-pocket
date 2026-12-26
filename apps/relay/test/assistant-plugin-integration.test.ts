import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { WebSocket } from "ws";
import type {
  ActionChainProbeResult, AssistantPluginConfigView, AssistantPluginHealth, AssistantSettings,
  DecisionBackendConfig, PluginModelsApiResponse,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

const origin = "https://pocket.example.com";
const baseUrl = origin + "/team/v1";
const model = "chat";
const backend: DecisionBackendConfig = { provider: "openai_json", model, baseUrl: baseUrl + "/chat/completions" };
const mediaId = "image-gen";
type Args = Record<string, unknown>;
type HostFrame = { id: string; type: string; method: string; params: Args };

async function fixture(t: TestContext) {
  const apiKey = randomUUID();
  const calls: HostFrame[] = [];
  const requests: string[] = [];
  const relay = new Relay({
    dbPath: ":memory:", adminToken: randomUUID(), log: () => {}, releasePollIntervalMs: 0,
    assistant: { targets: [{ provider: "primary", model, baseUrl, apiKey, protocol: "openai" }] },
    llm: async () => assert.fail("must not access a real model"),
    pluginModelSyncIntervalMs: 0, pluginModelAllowTestLoopbackOrigins: new Set([origin]),
    pluginModelFetchImpl: async (url, init) => {
      requests.push(String(url));
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + apiKey);
      return Response.json({ data: [{ id: "gpt-image-1" }] });
    },
  });
  let socket: WebSocket | undefined;
  t.after(async () => { socket?.terminate(); await relay.close(); });
  const port = await relay.listen(0, "127.0.0.1");
  const viewer = relay.store.createDevice({ name: "Owner", kind: "viewer" });
  const host = relay.store.createDevice({ name: "Desk", kind: "host" });
  async function api<T>(path: string, body?: unknown, token = viewer.token, status = 200) {
    const response = await fetch("http://127.0.0.1:" + port + "/v1/assistant/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.text();
    assert.ok(!data.includes(apiKey), "the settings, catalog and probe DTOs must not expose a credential");
    assert.equal(response.status, status);
    return JSON.parse(data) as T;
  }
  async function connect(reply: (frame: HostFrame) => Args) {
    const ws = socket = new WebSocket("ws://127.0.0.1:" + port + "/v1/ws", {
      headers: { authorization: "Bearer " + host.token },
    });
    ws.on("message", raw => {
      const frame = JSON.parse(raw.toString()) as HostFrame;
      if (frame.type !== "rpc" || !frame.method.startsWith("actionChain.")) return;
      calls.push(frame);
      ws.send(JSON.stringify({ type: "rpc_result", id: frame.id, ...reply(frame) }));
    });
    await once(ws, "open");
  }
  return { relay, host, api, apiKey, calls, requests, connect };
}

test("settings, health, manual catalog and live provider selection agree without persisting inherited values", async t => {
  const { api, requests, host, relay } = await fixture(t);
  await api("plugins/configs", undefined, host.token, 401);
  const initial = await api<AssistantSettings>("settings");
  assert.equal(initial.actionChainInheritedFromAssistant, undefined);
  const settings = await api<AssistantSettings>("settings", { actionChainEnabled: true });
  assert.equal(settings.actionChainInheritedFromAssistant, true);
  assert.ok(settings.actionChainEffectiveProviderLabel);
  assert.equal(settings.actionChainBackend, undefined);
  assert.equal(settings.actionChainHasApiKey, undefined);
  assert.ok(settings.pluginConfigs?.[mediaId]?.inheritedFromAssistant);
  const { configs, health } = await api<{
    configs: Record<string, AssistantPluginConfigView>; health: Record<string, AssistantPluginHealth>;
  }>("plugins/configs");
  assert.deepEqual(configs[mediaId], settings.pluginConfigs[mediaId]);
  assert.equal(configs[mediaId]!.secrets.apiKey?.set, false);
  assert.equal(health[mediaId]?.inheritedFromAssistant, true);
  assert.equal(health[mediaId]?.effectiveProviderLabel, configs[mediaId]!.effectiveProviderLabel);
  const check = await api<AssistantPluginHealth>("plugins/image-gen/test", {});
  assert.equal(check.inheritedFromAssistant, true);
  assert.deepEqual(requests, []);
  const preview = await api<PluginModelsApiResponse>("plugins/image-gen/models", { force: true });
  assert.ok(preview.catalog?.models.some(row => row.id === "gpt-image-1"));
  assert.deepEqual(requests, [baseUrl + "/models"]);
  assert.deepEqual(relay.config.getPluginConfigRaw(mediaId), { values: {}, secrets: {} });
  assert.equal(relay.config.getActionChainApiKey().hasKey, false);
  relay.config.apply({ rev: relay.config.rev(), executionMode: "acp" }, "Owner");
  const switched = await api<AssistantSettings>("settings");
  assert.equal(switched.actionChainInheritedFromAssistant, undefined);
  assert.equal(switched.pluginConfigs?.[mediaId]?.inheritedFromAssistant, undefined);
  assert.equal(relay.pluginModelCatalog.getCatalog(mediaId), null);
});

test("probe binds to the requested online host and exact tenant, and scrubs errors before the RPC journal", async t => {
  const { api, host, relay, calls, apiKey, connect } = await fixture(t);
  let failure = "";
  await connect(frame => failure
    ? { error: { code: "internal", message: failure } }
    : { result: { ok: true, latencyMs: 0, provider: backend.provider, detail: [frame.params.apiKey] } });
  const probe = (deviceId: string, draft = backend) =>
    api<ActionChainProbeResult>("action-chain/probe", { deviceId, backend: draft });
  assert.equal((await probe("offline")).ok, false);
  assert.equal(calls.length, 0, "offline host must not implicitly fall through to another machine");
  await probe(host.device.id, { ...backend, baseUrl: origin + "/another/v1" });
  assert.equal(calls[0]?.params.apiKey, undefined);
  assert.equal((await probe(host.device.id)).ok, true);
  assert.equal(calls[1]?.params.apiKey, apiKey);
  failure = "unexpected echo: " + apiKey;
  const masked = await probe(host.device.id);
  assert.equal(masked.ok, false);
  assert.ok(!masked.error?.includes("unexpected echo"), "hide the sensitive upstream diagnostic, not just a substring");
  failure = "private window title " + randomUUID();
  assert.equal((await probe(host.device.id)).error, failure, "preserve actionable errors only for the requesting viewer");
  const events = relay.events.query({ kind: "rpc" });
  assert.ok(events.some(entry => entry.msg.includes("actionChain.probe")));
  assert.ok(!JSON.stringify(events).includes(failure), "untrusted host error text must not become a durable log");
  assert.ok(!JSON.stringify(events).includes(apiKey), "the event log is written before the HTTP result is redacted");
});

test("assistant tool resolves the inherited route only while enabled and ignores forged model routing", async t => {
  const { api, host, relay, calls, apiKey, connect } = await fixture(t);
  await connect(() => ({ result: { status: "done", summary: apiKey, elapsedMs: 0, stepsExecuted: 0 } }));
  type Tool = (name: string, params: Args, turn: { occasion: "call" }) => Promise<{ out: string }>;
  const assistant = relay.assistant as unknown as { tool: Tool };
  const run = () => assistant.tool("run_action_chain", {
    device: host.device.id, goal: "inspect", backend: { ...backend, baseUrl: origin + "/other/v1" },
  }, { occasion: "call" });
  await api("settings", { actionChainEnabled: true });
  assert.ok(!(await run()).out.includes(apiKey));
  assert.equal(calls[0]?.method, "actionChain.run");
  assert.equal((calls[0]?.params.backend as DecisionBackendConfig)?.baseUrl, backend.baseUrl);
  assert.equal(calls[0]?.params._apiKey, apiKey);
  await api("settings", { actionChainEnabled: false });
  await assert.rejects(run, /未开启/);
  assert.equal(calls.length, 1);
});
