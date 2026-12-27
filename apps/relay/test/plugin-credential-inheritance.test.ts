import assert from "node:assert/strict";
import { IMAGE_FIXTURE_PNG_BASE64 } from "./imageUploadFixture.ts";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { DecisionBackendConfig } from "@herdr-pocket/protocol";
import { getSdkAssistantPlugin } from "../../../plugins/sdkRegistry.ts";
import { Store } from "../src/store.ts";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import type { LlmTarget } from "../src/assistant/llm.ts";
import { resolveActionChainAccess } from "../src/assistant/pluginInheritance.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PluginCapabilityLearner } from "../src/assistant/pluginCapabilityLearner.ts";
import { handlePluginModelRoutes } from "../src/assistant/pluginModelRoutes.ts";
import { PluginModelCatalogService } from "../src/assistant/pluginModelCatalog.ts";
import { AssistantPluginRuntime } from "../src/assistant/pluginRuntime.ts";
import { DEFAULT_PLUGINS, executePluginTool } from "../src/assistant/plugins.ts";

const origin = "https://gateway.example.com";
const baseUrl = origin + "/tenant/v1";
const otherTenant = origin + "/other/v1";
const provider = "primary";
const unsafeDrafts: Record<string, string>[] = [
  { baseUrl: otherTenant }, { provider: "gemini" }, { provider: "custom_http" }, { model: "private" },
];
const image = "image-gen";
const enabled = { [image]: true };
const apiKey = randomUUID();
const cloud: LlmTarget = { provider, model: "chat", baseUrl, apiKey, protocol: "openai" };
const fallback: LlmTarget = { ...cloud, provider: "fallback", apiKey: randomUUID() };

function fixture(t: TestContext, primary = cloud) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const cfg = new ConfigStore(store, new Sealer(null), { targets: [primary, fallback] });
  const config = (id: string) => cfg.getEffectivePluginConfig(id);
  const sdk = (fetchImpl: typeof fetch, onToolOutcome = () => {}) => {
    const runtime = new AssistantPluginRuntime({
      store, getPluginConfig: config, fetchImpl, onToolOutcome, allowTestLoopbackOrigins: new Set([origin]),
    });
    t.after(() => runtime.close());
    return runtime;
  };
  const decision = {
    getKey: () => cfg.getActionChainApiKey(),
    resolveAssistantBackend: (backend?: DecisionBackendConfig | null) => cfg.resolveAssistantDecision(backend),
  };
  return { store, cfg, config, sdk, decision };
}

test("only official credentialed media capabilities inherit; views and stored plugin settings stay independent", async t => {
  const { cfg, store, sdk, config } = fixture(t);
  const runtime = sdk(async () => assert.fail("health checks must be offline"));
  const views = cfg.getPluginConfigViews();
  assert.deepEqual(Object.keys(views).sort(), ["audio-tts", "image-gen", "video-gen"]);
  for (const [id, view] of Object.entries(views)) {
    assert.equal(view.inheritedFromAssistant, true);
    assert.ok(view.effectiveProviderLabel);
    assert.deepEqual(view.secrets.apiKey, { set: false, hint: null });
    assert.equal(view.values.baseUrl, undefined);
    const health = await runtime.healthCheck(id, { [id]: true });
    assert.equal(health.ok, true);
    assert.equal(health.inheritedFromAssistant, true);
    assert.equal(health.effectiveProviderLabel, view.effectiveProviderLabel);
    assert.deepEqual(cfg.getPluginConfigRaw(id), { values: {}, secrets: {} });
    assert.equal(config(id).secrets.apiKey, apiKey);
    assert.notEqual(config(id).values.model, cloud.model, "chat is not a generation model");
    assert.ok(!JSON.stringify({ view, health }).includes(apiKey));
  }
  for (const id of ["web-search", "doc-digest", "translate-pro", "sticker-studio", "custom"]) {
    assert.deepEqual(config(id), { values: {}, secrets: {} });
  }
  const optional = await runtime.healthCheck("sticker-studio", {});
  assert.equal(optional.ok, true, "local fallback remains usable");
  assert.equal(optional.repairAction, "enable_dependency");
  assert.equal(optional.dependencyId, image);
  assert.ok(!store.getSetting("assistant.pluginConfigs"));
});

test("invalid primary, wrong protocol and custom authentication cannot fall through to a different provider", t => {
  const excluded: Partial<LlmTarget>[] = [
    { protocol: "anthropic" }, { protocol: "openai-responses" }, { protocol: "ollama" },
    { auth: "none" }, { auth: "x-goog-api-key" }, { headers: { "x-tenant": "custom" } },
    { baseUrl: "http://gateway.example.com/v1" }, { baseUrl: "https://localhost/v1" },
    { baseUrl: baseUrl + "/chat/completions" }, { baseUrl: baseUrl + "?tenant=other" },
    { baseUrl: "https://user@gateway.example.com/v1" }, { model: "" }, { apiKey: "" },
  ];
  for (const patch of excluded) {
    const { cfg, config } = fixture(t, { ...cloud, ...patch });
    assert.equal(config(image).secrets.apiKey, undefined);
    assert.equal(cfg.resolveAssistantDecision(), undefined);
    assert.deepEqual(cfg.listAssistantDecisionCandidates(), []);
  }
});

test("provider selection, key rotation, auth and path edits, ACP switch and workspace isolation are live", t => {
  const { cfg, config } = fixture(t);
  const isolated = fixture(t, fallback);
  assert.equal(config(image).secrets.apiKey, apiKey);
  assert.equal(isolated.config(image).secrets.apiKey, fallback.apiKey);
  const change = (patch: Partial<LlmTarget>) =>
    cfg.apply({ rev: cfg.rev(), providers: [{ id: provider, ...patch }] }, "owner");
  change({ baseUrl: otherTenant });
  assert.equal(config(image).secrets.apiKey, undefined);
  const rotated = randomUUID();
  change({ apiKey: rotated });
  assert.equal(config(image).secrets.apiKey, rotated);
  change({ baseUrl });
  assert.equal(config(image).secrets.apiKey, undefined);
  change({ apiKey: randomUUID() });
  change({ auth: "x-api-key" });
  assert.equal(config(image).secrets.apiKey, undefined);
  cfg.apply({ rev: cfg.rev(), models: [{ provider: fallback.provider, model: "gpt-image-1" }] }, "owner");
  assert.equal(config(image).secrets.apiKey, fallback.apiKey);
  assert.equal(config(image).values.model, "gpt-image-1");
  cfg.apply({ rev: cfg.rev(), executionMode: "acp" }, "owner");
  assert.equal(config(image).secrets.apiKey, undefined);
  assert.equal(cfg.resolveAssistantDecision(), undefined);
  assert.equal(isolated.config(image).secrets.apiKey, fallback.apiKey);
});

test("explicit credentials win; draft, partial and same-origin path or protocol edits never borrow a key", async t => {
  const { sdk, cfg, config } = fixture(t);
  const runtime = sdk(async () => assert.fail("unexpected fetch"));
  for (const values of unsafeDrafts) {
    const health = await runtime.healthCheck(image, enabled, { values, secrets: {} });
    assert.equal(health.repairAction, "configure_plugin");
    assert.equal(health.inheritedFromAssistant, undefined);
    assert.equal(config(image).secrets.apiKey, apiKey);
  }
  const overlong = baseUrl + "/tenant".repeat(baseUrl.length ** 2);
  assert.throws(() => cfg.apply({ rev: cfg.rev(), providers: [{ id: provider, baseUrl: overlong }] }, "owner"), /过长/);
  assert.throws(() => cfg.savePluginConfig(image, { values: { baseUrl: overlong } }, "owner"), /过长/);
  const explicit = randomUUID();
  cfg.savePluginConfig(image, { values: { model: "private" } }, "owner");
  assert.equal(config(image).secrets.apiKey, undefined);
  cfg.savePluginConfig(image, { values: { baseUrl }, secrets: { apiKey: explicit } }, "owner");
  assert.equal(config(image).secrets.apiKey, explicit);
  assert.equal(cfg.getPluginConfigView(image).inheritedFromAssistant, undefined);
  cfg.savePluginConfig(image, { values: { baseUrl: otherTenant } }, "owner");
  assert.equal(config(image).secrets.apiKey, undefined);
  cfg.savePluginConfig(image, { secrets: { apiKey: explicit } }, "owner");
  cfg.savePluginConfig(image, { values: { provider: "custom_http" } }, "owner");
  assert.equal(config(image).secrets.apiKey, undefined);
});

test("custom SDK definitions cannot obtain inherited secrets by claiming an official ID", async t => {
  const { config } = fixture(t);
  const original = getSdkAssistantPlugin(image)!;
  let leaked: string | undefined;
  const runtime = new AssistantPluginRuntime({
    getPluginConfig: config, plugins: [{ ...original, healthCheck(ctx) {
      leaked = ctx.getSecret("apiKey");
      return { ok: true, state: "ready", message: "checked" };
    } }],
  });
  t.after(() => runtime.close());
  const result = await runtime.healthCheck(image, enabled);
  assert.equal(result.ok, true);
  assert.equal(leaked, undefined);
  assert.equal(result.inheritedFromAssistant, undefined);
});

test("official SDK call uses the exact tenant, rejects authenticated redirects, echo and stale results", async t => {
  const { cfg, sdk } = fixture(t);
  const requests: string[] = [];
  let response = () => Response.json({ data: [{ b64_json: IMAGE_FIXTURE_PNG_BASE64 }] });
  let persisted = false;
  const runtime = sdk(async (url, init) => {
    requests.push(String(url));
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + apiKey);
    assert.equal(init?.redirect, "manual");
    return response();
  }, () => { persisted = true; });
  const run = () => runtime.executeTool("image_generate", { prompt: "sunrise" }, enabled);
  assert.ok((await run())?.media?.length);
  const delivered = runtime.mediaStore.list({})[0]!;
  assert.equal(delivered.mimeType, "image/png");
  assert.deepEqual(Buffer.from(runtime.mediaStore.readForDownload(delivered.assetId)!.bytes), Buffer.from(IMAGE_FIXTURE_PNG_BASE64, "base64"));
  assert.deepEqual(requests, [baseUrl + "/images/generations"]);
  response = () => Response.redirect(otherTenant, 307);
  await assert.rejects(run, /禁止重定向/);
  assert.equal(requests.length, 2);
  response = () => Response.json({ data: [{ revised_prompt: apiKey, b64_json: "AAAA" }] });
  await assert.rejects(run, /敏感信息/);
  response = () => Response.json({ data: [{ b64_json: Buffer.from(apiKey).toString("base64") }] });
  await assert.rejects(run, /敏感信息/);
  assert.equal(runtime.mediaStore.list({}).length, 1);
  response = () => {
    cfg.apply({ rev: cfg.rev(), providers: [{ id: provider, apiKey: randomUUID() }] }, "owner");
    return Response.json({ data: [{ b64_json: "AAAA" }] });
  };
  await assert.rejects(run, /配置已变化/);
  assert.equal(persisted, false);
});

test("catalog only fetches on demand, never carries a key into a changed draft or persists inherited results", async t => {
  const { store, cfg, config } = fixture(t);
  const seen: string[] = [];
  let result = () => Response.json({ data: [{ id: "gpt-image-1" }] });
  let persisted = false;
  const svc = new PluginModelCatalogService({
    store, getPluginConfig: config, getEnabledPlugins: () => enabled,
    onCatalogUpdated: () => { persisted = true; }, allowTestLoopbackOrigins: new Set([origin]),
    fetchImpl: async (url, init) => {
      assert.equal(String(url), baseUrl + "/models");
      seen.push(new Headers(init?.headers).get("authorization")!);
      return result();
    },
  });
  await svc.runBackgroundSyncCycle();
  svc.triggerBackgroundRefresh(image, true);
  svc.refreshIfStale(image);
  for (const values of unsafeDrafts) {
    await assert.rejects(() => svc.fetchModels(image, { draft: { values } }), /请先填写/);
  }
  assert.deepEqual(seen, []);
  const preview = await svc.fetchModelsWithMeta(image);
  assert.equal(preview.ephemeral, true);
  assert.equal(svc.getCatalog(image)?.models[0]?.id, "gpt-image-1");
  assert.equal(persisted, false);
  assert.ok(!store.getSetting("assistant.pluginModelCatalogs.v1"));
  cfg.apply({ rev: cfg.rev(), models: [{ provider, model: "new-chat" }] }, "owner");
  assert.equal(svc.getCatalog(image), null);
  await svc.fetchModels(image);
  const rotated = randomUUID();
  cfg.apply({ rev: cfg.rev(), providers: [{ id: provider, apiKey: rotated }] }, "owner");
  assert.equal(svc.getCatalog(image), null);
  result = () => Response.json({ data: [{ id: rotated }] });
  await assert.rejects(() => svc.fetchModels(image), /敏感信息/);
  assert.deepEqual(seen, [apiKey, apiKey, rotated].map(key => "Bearer " + key));
  result = () => {
    cfg.apply({ rev: cfg.rev(), executionMode: "acp" }, "owner");
    return Response.json({ data: [{ id: "private" }] });
  };
  await assert.rejects(() => svc.fetchModels(image), /配置已变化/);
  assert.equal(svc.getCatalog(image), null);
});

test("native image credentials only reach the matching native tenant, not unrelated SDKs", async t => {
  const native = origin + "/tenant/v1beta";
  const { cfg, config } = fixture(t, { ...cloud, baseUrl: native, protocol: "gemini", model: "gemini-2.5-flash-image" });
  assert.equal(config("video-gen").secrets.apiKey, undefined);
  assert.equal(config("audio-tts").secrets.apiKey, undefined);
  assert.equal(cfg.resolveAssistantDecision()?.backend.baseUrl, native + "/decisions");
  let reached = false;
  const svc = new PluginModelCatalogService({
    getPluginConfig: config, allowTestLoopbackOrigins: new Set([origin]),
    fetchImpl: async (url, init) => {
      assert.equal(String(url), native + "/models");
      assert.equal(new Headers(init?.headers).get("x-goog-api-key"), apiKey);
      reached = true;
      return Response.json({ models: [] });
    },
  });
  await svc.fetchModels(image);
  assert.ok(reached);
});

test("action chain probes and execution pin the same endpoint; dedicated key wins and cannot follow an edit", t => {
  const { cfg, store, decision } = fixture(t);
  const { backend, apiKey: inherited } = resolveActionChainAccess(decision);
  assert.equal(inherited, apiKey);
  assert.ok(backend);
  assert.equal(backend.baseUrl, baseUrl + "/chat/completions");
  assert.equal(resolveActionChainAccess(decision, backend).apiKey, apiKey);
  for (const patch of [
    { provider: "systemone" as const }, { baseUrl: otherTenant }, { model: "other" },
    { localAuthSource: "assistant:fallback" }, { apiKeyEnv: "CUSTOM_SECRET" },
  ]) {
    assert.equal(resolveActionChainAccess(decision, { ...backend, ...patch }).apiKey, undefined);
  }
  const dedicated = randomUUID();
  store.putSetting("assistant.action_chain_backend", backend);
  cfg.sealActionChainApiKey(dedicated);
  assert.equal(resolveActionChainAccess(decision, backend).apiKey, dedicated);
  assert.equal(resolveActionChainAccess(decision, { ...backend, baseUrl: otherTenant }).apiKey, undefined);
  assert.equal(resolveActionChainAccess(decision, backend, "explicit").apiKey, "explicit");
  assert.ok(!JSON.stringify(store.getSetting("assistant.action_chain_api_key_sealed")).includes(dedicated));
  const unbound = { getKey: () => ({ hasKey: true, secret: dedicated }) };
  assert.equal(resolveActionChainAccess(unbound, backend).apiKey, undefined);
  store.putSetting("assistant.action_chain_backend", { provider: "gemini_decisions" });
  cfg.sealActionChainApiKey(dedicated);
  assert.equal(resolveActionChainAccess(decision, { provider: "gemini_decisions" }).apiKey, undefined);
  cfg.sealActionChainApiKey(null);
  assert.equal(resolveActionChainAccess(decision, backend).apiKey, apiKey);
});

test("action-chain tool ignores model-supplied credentials and sanitizes host success and failure echoes", async t => {
  const { decision } = fixture(t);
  const { backend } = resolveActionChainAccess(decision);
  let fail = false;
  const run = () => executePluginTool("run_action_chain", {
    goal: "inspect", backend: { ...backend, baseUrl: otherTenant }, _apiKey: "untrusted",
  }, {
    plugins: DEFAULT_PLUGINS, webhooks: [], actionChainEnabled: true, actionChainBackend: backend, actionChainApiKey: apiKey,
    resolveDevice: () => "fixture", deviceName: () => "fixture", requireConfirm: () => null,
    callHost: async <T>(_device: string, _method: string, params: Record<string, unknown>) => {
      assert.deepEqual(params.backend, backend);
      assert.equal(params._apiKey, apiKey);
      if (fail) throw new Error(apiKey);
      return { status: "done", summary: apiKey, elapsedMs: 0, stepsExecuted: 0 } as T;
    },
  });
  assert.ok(!(await run())!.out.includes(apiKey));
  fail = true;
  await assert.rejects(run, /REDACTED/);
});

test("legacy phone and action secrets adopt only the original persisted authority before any edits", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const sealer = new Sealer(null);
  const phone = randomUUID();
  const dedicated = randomUUID();
  const backend: DecisionBackendConfig = { provider: "openai_json", baseUrl, model: cloud.model };
  store.putSetting("assistant.action_chain_api_key_sealed", sealer.seal(dedicated));
  store.putSetting("assistant.action_chain_backend", backend);
  store.putSetting("assistant.config", {
    rev: 0, models: [{ provider, model: cloud.model }],
    providers: { [provider]: { baseUrl, protocol: cloud.protocol, keyFor: origin, key: sealer.seal(phone) } },
  });
  const boot = () => new ConfigStore(store, sealer, { targets: [] });
  const cfg = boot();
  assert.equal(cfg.getEffectivePluginConfig(image).secrets.apiKey, phone);
  const saved = { getKey: () => cfg.getActionChainApiKey() };
  assert.equal(resolveActionChainAccess(saved, backend).apiKey, dedicated);
  const changed = { ...backend, baseUrl: otherTenant };
  store.putSetting("assistant.action_chain_backend", changed);
  cfg.apply({ rev: cfg.rev(), providers: [{ id: provider, baseUrl: otherTenant }] }, "owner");
  const restarted = boot();
  assert.equal(restarted.getEffectivePluginConfig(image).secrets.apiKey, undefined);
  assert.equal(resolveActionChainAccess({ getKey: () => restarted.getActionChainApiKey() }, changed).apiKey, undefined);
  assert.ok(!JSON.stringify(store.getSetting("assistant.config")).includes(phone));
  store.putSetting("assistant.config", { rev: 0, providers: {} });
  assert.deepEqual(boot().getPluginConfigViews(), {});
});

test("model and learning routes expose only scoped previews, not independent profiles, usage or secrets", async t => {
  const { store, cfg, config } = fixture(t);
  const learner = new PluginCapabilityLearner({ store });
  const previous = "private-image";
  learner.recordPluginToolOutcome({ pluginId: image, toolName: "image_generate", modelId: previous, ok: true, latencyMs: 0 });
  const before = learner.getPluginLearning(image);
  assert.ok(before.usage.length);
  const svc = new PluginModelCatalogService({
    getPluginConfig: config, allowTestLoopbackOrigins: new Set([origin]),
    fetchImpl: async () => Response.json({ data: [{ id: "gpt-image-1" }] }),
  });
  const request = async (method: string, suffix: string) => {
    let payload;
    assert.ok(await handlePluginModelRoutes({
      req: { method } as IncomingMessage, res: {} as ServerResponse,
      path: "/v1/assistant/plugins/" + image + "/" + suffix,
      catalogService: svc, capabilityLearner: learner,
      readJson: async () => ({}), sendError: () => assert.fail("unexpected error"),
      sendJson: (_res, status, body) => { assert.equal(status, 200); payload = JSON.stringify(body); },
    }));
    assert.ok(payload);
    assert.ok(!String(payload).includes(previous));
    assert.ok(!String(payload).includes(apiKey));
    return JSON.parse(payload) as { profiles: { modelId: string }[]; usage: unknown[] };
  };
  for (const [method, path] of [["POST", "models"], ["GET", "models"], ["GET", "learning"]] as const) {
    const result = await request(method, path);
    assert.equal(result.profiles[0]?.modelId, "gpt-image-1");
    assert.deepEqual(result.usage, []);
  }
  cfg.apply({ rev: cfg.rev(), models: [{ provider: fallback.provider, model: fallback.model }] }, "owner");
  assert.deepEqual((await request("GET", "learning")).profiles, []);
  assert.deepEqual(learner.getPluginLearning(image), before);
});
