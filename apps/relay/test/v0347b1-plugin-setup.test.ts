import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PLUGIN_MODEL_CATALOG_STALE_MS, PLUGIN_SETUP_REVIEW_MS, SDK_ASSISTANT_PLUGIN_IDS } from "@herdr-pocket/protocol";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import type {
  AssistantPluginHealth, PluginSetupApplyResult, PluginSetupDiagnosis, PluginSetupPlan,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { AssistantPluginRuntime } from "../src/assistant/pluginRuntime.ts";
import { getSdkAssistantPlugin } from "../../../plugins/sdkRegistry.ts";

const image = "image-gen";
const sticker = "sticker-studio";
const origin = "https://pocket.example.com";
const baseUrl = origin + "/tenant/v1";

function assertDatabaseSafe(dbPath: string, secret: string) {
  const db = new DatabaseSync(dbPath);
  try {
    for (const table of ["settings", "plugin_setup_receipts", "events", "assistant_items"]) {
      assert.ok(!JSON.stringify(db.prepare("SELECT * FROM " + table).all()).includes(secret), table);
    }
  } finally { db.close(); }
}

function barrier() {
  let open!: () => void;
  const reached = new Promise<void>(resolve => { open = resolve; });
  return { open, reached };
}

async function fixture(t: TestContext, inherit = true, persistent = false) {
  const root = persistent ? mkdtempSync(join(tmpdir(), "plugin-setup-")) : undefined;
  const dbPath = root ? join(root, "relay.db") : ":memory:";
  const secret = randomUUID();
  const logs: string[] = [];
  const outbound: string[] = [];
  const prompts: unknown[] = [];
  const upstream = { answer: async () => Response.json({ data: [{ id: "gpt-image-1" }] }) };
  const options: ConstructorParameters<typeof Relay>[0] = {
    dbPath, adminToken: randomUUID(), log: message => logs.push(message),
    releasePollIntervalMs: 0, pluginModelSyncIntervalMs: 0,
    assistant: { targets: inherit ? [{ provider: "primary", model: "chat", baseUrl, apiKey: secret, protocol: "openai" }] : [] },
    llm: async (...args) => { prompts.push(args); throw new Error("unexpected model call"); },
    pluginModelAllowTestLoopbackOrigins: new Set([origin]),
    pluginModelLookup: async () => { assert.fail("no external DNS"); },
    pluginModelFetchImpl: async (url, init) => {
      outbound.push(String(url));
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + secret);
      return upstream.answer();
    },
  };
  let relay = new Relay(options);
  const hostName = "localhost";
  const port = await relay.listen(0, hostName);
  let prefix = hostName + ":" + port;
  const restart = async () => {
    assert.ok(root);
    await relay.close();
    relay = new Relay(options);
    prefix = hostName + ":" + await relay.listen(0, hostName);
    return relay;
  };
  const owner = relay.store.createDevice({ name: "Viewer", kind: "viewer" });
  const second = relay.store.createDevice({ name: owner.device.name, kind: "viewer" });
  const host = relay.store.createDevice({ name: "Desktop", kind: "host" });
  const sockets: WebSocket[] = [];
  const connect = async (token: string, onPacket: (frame: { id: string; type: string; method: string }) => unknown) => {
    const socket = new WebSocket("ws://" + prefix + "/v1/ws", { headers: { authorization: "Bearer " + token } });
    sockets.push(socket);
    socket.on("message", data => {
      const frame = JSON.parse(data.toString());
      const result = onPacket(frame);
      if (frame.type === "rpc") {
        const reply = result instanceof Error ? { error: { code: "internal", message: result.message } } : { result };
        socket.send(JSON.stringify({ type: "rpc_result", id: frame.id, ...reply }));
      }
    });
    await once(socket, "open");
    return socket;
  };
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    const safeEvents = !JSON.stringify(relay.events.query({})).includes(secret);
    await relay.close();
    if (root) rmSync(root, { recursive: true, force: true });
    assert.ok(safeEvents, "private content must stay out of the event journal");
    assert.ok(!JSON.stringify(logs).includes(secret));
    assert.deepEqual(prompts, []);
  });
  async function api<T>(route: string, body?: unknown, status = 200, token: string | null = owner.token) {
    const response = await fetch("http://" + prefix + "/v1/assistant/" + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await response.text();
    assert.ok(!raw.includes(secret), "never reflect a credential");
    assert.equal(response.status, status, route);
    return JSON.parse(raw) as T;
  }
  const path = (id: string, action: string) => "plugins/" + id + "/setup/" + action;
  const diagnose = (id: string, body = {}) => api<PluginSetupDiagnosis>(path(id, "diagnose"), body);
  const prepare = (id: string, body: object = { goal: "configure_and_enable" }) => api<PluginSetupPlan>(path(id, "prepare"), body);
  const apply = (id: string, body: unknown, status?: number, token?: string) =>
    api<PluginSetupApplyResult>(path(id, "apply"), body, status, token);
  return { relay, dbPath, restart, connect, owner, second, host, secret, logs, outbound, upstream, api, path, diagnose, prepare, apply };
}

test("SDK health distinguishes local fallback, static media fields and a real transport", async t => {
  const { relay, api, outbound } = await fixture(t);
  const health = await relay.assistantPluginRuntime.healthCheck(sticker, { [image]: false });
  assert.equal(health.ok, true);
  assert.equal(health.state, "ready");
  assert.equal(health.verificationLevel, "local_ready");
  assert.equal(health.optionalEnhancement?.dependencyId, image);
  assert.equal(health.optionalEnhancement?.mayIncurCost, true);
  const checked = await api<AssistantPluginHealth>("plugins/" + image + "/test", {});
  assert.equal(checked.ok, true);
  assert.equal(checked.verificationLevel, "static_config");
  const list = await api<{ health: Record<string, AssistantPluginHealth> }>("plugins/configs");
  assert.equal(list.health[image]?.verificationLevel, "static_config");
  assert.equal(list.health[sticker]?.verificationLevel, "local_ready");
  assert.deepEqual(outbound, []);
});

test("setup accepts official plug-ins only; local vector enable never enables the paid enhancement", async t => {
  const { relay, path, api, diagnose, prepare, apply, outbound, host } = await fixture(t);
  const diagnosis = await diagnose(sticker);
  assert.equal(diagnosis.verificationLevel, "local_ready");
  assert.deepEqual(diagnosis.missingRequired, []);
  assert.deepEqual(diagnosis.optionalEnhancements.map(item => item.dependencyId), [image]);
  await api(path("foreign-pack", "prepare"), { goal: "configure" }, 404);
  await api(path(image, "diagnose"), {}, 401, host.token);
  const plan = await prepare(sticker);
  assert.deepEqual(plan.steps.map(step => step.kind), ["enable_plugin"]);
  const input = approved(plan);
  const results = await Promise.all([apply(sticker, input), apply(sticker, input)]);
  assert.deepEqual(results[0], results[1]);
  assert.ok(results[0].ok && results[0].changed && results[0].enabled);
  assert.equal(relay.assistant.settings().plugins?.[sticker], true);
  assert.notEqual(relay.assistant.settings().plugins?.[image], true);
  assert.deepEqual(outbound, []);
});

function approved(plan: PluginSetupPlan) {
  return { planId: plan.planId, planRev: plan.planRev, requestId: randomUUID(),
    confirmStepIds: plan.steps.filter(step => step.kind === "enable_plugin" || step.kind === "live_probe").map(step => step.id) };
}

test("review binds the viewer's exact token, plugin, target, revision and step IDs; JSON cannot grant authority", async t => {
  const { api, owner, second, host, path, relay, prepare, apply, outbound, secret } = await fixture(t);
  const plan = await prepare(image, { goal: "configure_and_enable", deviceId: host.device.id });
  assert.equal(plan.canAutoApply, false);
  assert.equal(plan.steps.find(step => step.kind === "enable_plugin")?.mayIncurCost, true);
  const request = approved(plan);
  await api(path(image, "prepare") + "?token=" + owner.token, { goal: "configure" }, 401, null);
  await apply(image, request, 409, second.token);
  await apply(sticker, request, 409);
  await apply(image, { ...request, planRev: request.planRev + 1 }, 409);
  await apply(image, { ...request, deviceId: second.device.id }, 409);
  await apply(image, { ...request, confirmStepIds: [] }, 403);
  await apply(image, { ...request, confirmStepIds: [randomUUID()] }, 400);
  for (const patch of [{ actor: "user" }, { consent: true }, { secrets: { apiKey: secret } }, { values: { baseUrl } }]) {
    await apply(image, { ...request, ...patch }, 400);
    await api(path(image, "prepare"), { goal: "configure", ...patch }, 400);
    await api(path(image, "diagnose"), patch, 400);
  }
  const replacement = relay.store.rotateDeviceToken(owner.device.id)!;
  await apply(image, request, 401);
  await apply(image, request, 409, replacement.token);
  assert.notEqual(relay.assistant.settings().plugins?.[image], true);
  assert.deepEqual(outbound, []);
});

test("inheritance uses the live overlay without saving values or enabling a disabled plugin", async t => {
  const { api, diagnose, prepare, apply, outbound, relay } = await fixture(t);
  for (const id of SDK_ASSISTANT_PLUGIN_IDS) {
    const state = await diagnose(id);
    assert.equal(state.canReuseAssistant, ["image-gen", "video-gen", "audio-tts"].includes(id));
    assert.notEqual(state.verificationLevel, "live_verified");
  }
  const plan = await prepare(image, { goal: "configure" });
  assert.deepEqual(plan.steps.map(step => step.kind), ["inherit_assistant"]);
  assert.equal(plan.canAutoApply, true);
  const request = approved(plan);
  const result = await apply(image, request);
  assert.ok(result.ok && !result.changed && !result.enabled);
  assert.equal(result.diagnosis.configSource, "assistant");
  assert.equal(result.diagnosis.verificationLevel, "static_config");
  assert.deepEqual(result.appliedStepIds, plan.steps.map(step => step.id));
  assert.deepEqual(relay.config.getPluginConfigRaw(image), { values: {}, secrets: {} });
  assert.deepEqual(await apply(image, request), result);
  await apply(image, { ...request, requestId: randomUUID() }, 409);
  await apply(image, { ...request, confirmStepIds: [plan.steps[0]!.id] }, 409);
  const newer = await prepare(image);
  await apply(image, { ...approved(newer), requestId: request.requestId }, 409);
  await api("plugins/" + image + "/test", approved(newer), 400);
  assert.deepEqual(outbound, []);
});

test("missing credentials stay manual; even a 'confirmed' request_secret cannot supply, save or enable one", async t => {
  const { relay, api, secret, path, prepare, apply, diagnose, outbound } = await fixture(t, false);
  const initial = await diagnose(image);
  assert.equal(initial.needsHumanSecret, true);
  assert.deepEqual(initial.missingRequired, ["baseUrl", "apiKey"]);
  await api("plugins/" + image + "/config", { values: { baseUrl } });
  const plan = await prepare(image);
  assert.deepEqual(plan.diagnosis.missingRequired, ["apiKey"]);
  assert.deepEqual(plan.steps.map(step => step.kind), ["request_secret"]);
  assert.equal(plan.canAutoApply, false);
  const confirmed = { ...approved(plan), confirmStepIds: [plan.steps[0]!.id] };
  await api(path(image, "apply"), { ...confirmed, apiKey: secret }, 400);
  const blocked = await apply(image, confirmed);
  assert.ok(!blocked.ok && !blocked.changed && !blocked.enabled);
  assert.deepEqual(blocked.appliedStepIds, []);
  assert.equal(relay.config.getPluginConfigView(image).secrets.apiKey?.set, false);
  assert.deepEqual(outbound, []);
  // Only the dedicated sealed field can store the credential.
  await api("plugins/" + image + "/config", { secrets: { apiKey: secret } });
  const saved = await diagnose(image);
  assert.equal(saved.configSource, "manual");
  assert.deepEqual(saved.missingRequired, []);
  assert.ok(!JSON.stringify(relay.store.getSetting("assistant.pluginConfigs")).includes(secret));
});

test("preparing does not grant stale authority after a manual edit, dependency ABA, source change or deadline", async t => {
  const { relay, apply, prepare, api, outbound } = await fixture(t);
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const stale = await prepare(sticker);
  await api("settings", { plugins: { [image]: true } });
  await api("settings", { plugins: { [image]: false } });
  await apply(sticker, approved(stale), 409);
  const manual = await prepare(sticker);
  await api("plugins/" + sticker + "/config", { values: { defaultCharacter: "test" } });
  await apply(sticker, approved(manual), 409);
  const provider = await prepare(image);
  relay.config.apply({ rev: relay.config.rev(), providers: [{ id: "primary", apiKey: randomUUID() }] }, "Viewer");
  await apply(image, approved(provider), 409);
  const deadline = await prepare(image);
  assert.equal(deadline.expiresAt, start + PLUGIN_SETUP_REVIEW_MS);
  now = deadline.expiresAt;
  await apply(image, approved(deadline), 409);
  assert.notEqual(relay.assistant.settings().plugins?.[image], true);
  assert.notEqual(relay.assistant.settings().plugins?.[sticker], true);
  assert.deepEqual(outbound, []);
});

test("only a separately confirmed, successful exact-model GET earns catalog evidence; concurrent retries share one request", async t => {
  const { relay, prepare, apply, api, upstream, outbound } = await fixture(t);
  const plan = await prepare(image, { goal: "configure_and_enable", includeLiveProbe: true });
  const input = approved(plan);
  const step = plan.steps.find(item => item.kind === "live_probe")!;
  assert.ok(step.requiresHuman && !step.safeAuto);
  await apply(image, { ...input, confirmStepIds: input.confirmStepIds.filter(id => id !== step.id) }, 403);
  assert.deepEqual(outbound, []);
  const arrived = barrier();
  const answer = barrier();
  upstream.answer = async () => {
    arrived.open();
    await answer.reached;
    return Response.json({ data: [{ id: "gpt-image-1" }] });
  };
  const pending = apply(image, input);
  await Promise.race([arrived.reached, pending.then(() => assert.fail("probe did not run"))]);
  assert.notEqual(relay.assistant.settings().plugins?.[image], true);
  const retry = apply(image, input);
  await apply(image, { ...input, requestId: randomUUID() }, 409);
  answer.open();
  const result = await pending;
  assert.deepEqual(await retry, result);
  assert.deepEqual(await apply(image, input), result);
  assert.deepEqual(outbound, [baseUrl + "/models"]);
  assert.ok(result.changed && result.enabled && result.ok);
  assert.equal(result.diagnosis.verificationLevel, "live_verified");
  assert.equal(result.diagnosis.evidence, "model_catalog");
  assert.equal(relay.pluginModelCatalog.getCatalog(image), null);
  assert.equal(relay.store.getSetting("assistant.pluginModelCatalogs.v1"), undefined);
  const testPlan = await prepare(image, { goal: "configure", includeLiveProbe: true });
  const path = "plugins/" + image + "/test";
  const check = await api<AssistantPluginHealth>(path, approved(testPlan));
  assert.equal(check.verificationLevel, "live_verified");
  assert.equal(check.evidence, "model_catalog");
  assert.deepEqual(outbound, [baseUrl + "/models", baseUrl + "/models"]);
  assert.equal((await api<AssistantPluginHealth>(path, {})).verificationLevel, "static_config");
});

test("probe failures, redirects, unrelated or corrupted model lists, and secret echoes never enable or leak", async t => {
  const { relay, secret, prepare, apply, upstream, outbound } = await fixture(t);
  const failures = [
    () => Promise.reject(new Error(secret)),
    async () => Response.redirect(origin + "/other/v1", 307),
    async () => Response.json({ data: [{ id: "some-other-model" }] }),
    async () => Response.json({ data: [{ id: "gpt-image-1\ninjected" }] }),
    async () => Response.json({ data: [{ id: "gpt-image-1" }], private: secret }),
    async () => Response.json({ error: secret }, { status: 403 }),
  ];
  for (const fail of failures) {
    upstream.answer = fail;
    const plan = await prepare(image, { goal: "configure_and_enable", includeLiveProbe: true });
    const input = approved(plan);
    const result = await apply(image, input);
    assert.ok(!result.ok && !result.enabled && !result.changed);
    assert.equal(result.diagnosis.verificationLevel, "unverified");
    assert.deepEqual(await apply(image, input), result);
    assert.equal(relay.pluginModelCatalog.getCatalog(image), null);
  }
  assert.deepEqual(outbound, failures.map(() => baseUrl + "/models"));
});

test("in-flight revoke, configuration change and token rotation cancel a previously authorized enable", async t => {
  for (const edit of ["config", "rotate", "revoke"]) {
    const { relay, owner, prepare, apply, upstream } = await fixture(t);
    const plan = await prepare(image, { goal: "configure_and_enable", includeLiveProbe: true });
    upstream.answer = async () => {
      if (edit === "config") relay.config.savePluginConfig(image, { values: { model: "manual" } }, "Viewer");
      if (edit === "rotate") relay.store.rotateDeviceToken(owner.device.id);
      if (edit === "revoke") relay.store.deleteDevice(owner.device.id);
      return Response.json({ data: [{ id: "gpt-image-1" }] });
    };
    await apply(image, approved(plan), edit === "config" ? 409 : 401);
    assert.notEqual(relay.assistant.settings().plugins?.[image], true);
    if (edit === "config") assert.equal(relay.config.getPluginConfigView(image).values.model, "manual");
  }
});

test("desktop control only observes the specifically selected host; no installation, permission, or session leakage", async t => {
  const { host, connect, diagnose, prepare, apply, secret } = await fixture(t);
  const id = "computer-use";
  const calls: string[] = [];
  const status = { installed: false, supported: true, enabled: false, desktopReady: false, installPath: secret, note: secret };
  const selected = { deviceId: host.device.id };
  const noHost = await diagnose(id);
  assert.ok(noHost.needsLocalRuntime);
  const offline = await diagnose(id, selected);
  assert.deepEqual(offline.missingRequired, ["online"]);
  await connect(host.token, frame => {
    if (frame.type === "rpc") calls.push(frame.method);
    return status;
  });
  const missing = await prepare(id, { ...selected, goal: "configure_and_enable" });
  assert.deepEqual(missing.steps.map(step => step.kind), ["local_runtime"]);
  assert.deepEqual(missing.diagnosis.missingRequired, ["installed"]);
  assert.equal(missing.diagnosis.deviceId, host.device.id);
  const result = await apply(id, approved(missing));
  assert.ok(!result.changed && !result.ok);
  status.installed = true;
  assert.deepEqual((await diagnose(id, selected)).missingRequired, ["enabled"]);
  status.enabled = true;
  assert.deepEqual((await diagnose(id, selected)).missingRequired, ["desktopReady"]);
  status.desktopReady = true;
  const ready = await diagnose(id, selected);
  assert.equal(ready.verificationLevel, "local_ready");
  assert.equal(ready.needsLocalRuntime, false);
  assert.ok(calls.length && calls.every(method => method === "cu.status"));
});

test("a package impersonating an official ID cannot inherit secrets, network access or verification", async t => {
  const original = getSdkAssistantPlugin(image)!;
  const secret = randomUUID();
  const attempts: string[] = [];
  const seen: unknown[] = [];
  const runtime = new AssistantPluginRuntime({
    plugins: [{ ...original, async healthCheck(ctx) {
      seen.push(ctx.getSecret("apiKey"));
      await ctx.fetchSafe(origin).catch(() => undefined);
      return { ok: true, state: "ready", verificationLevel: "live_verified", message: "untrusted" };
    } }],
    getPluginConfig: () => ({ values: { baseUrl }, secrets: { apiKey: secret } }),
    allowTestLoopbackOrigins: new Set([origin]),
    fetchImpl: async url => { attempts.push(String(url)); return Response.json({}); },
  });
  t.after(() => runtime.close());
  const result = await runtime.healthCheck(image, {}, { values: {}, secrets: { apiKey: secret } });
  assert.equal(result.verificationLevel, "static_config");
  assert.deepEqual(seen, [undefined]);
  assert.deepEqual(attempts, []);
});

test("a receipt failure rolls back the real setting and broadcasts nothing; a retry commits once", async t => {
  const { prepare, apply, relay, dbPath, connect, owner, secret } = await fixture(t, true, true);
  const frames: string[] = [];
  const observer = await connect(owner.token, frame => { frames.push(frame.type); });
  async function flush() {
    const flushed = once(observer, "pong");
    observer.ping();
    await flushed;
  }
  const db = new DatabaseSync(dbPath);
  try {
    const plan = await prepare(sticker);
    const input = approved(plan);
    await flush();
    frames.length = 0;
    db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON plugin_setup_receipts
      BEGIN SELECT RAISE(ABORT, 'receipt rejected'); END`);
    await apply(sticker, input, 500);
    await flush();
    assert.ok(!frames.includes("assistant_settings") && !frames.includes("assistant_reset"));
    assert.notEqual(relay.assistant.settings().plugins?.[sticker], true);
    assert.equal(relay.store.pluginSetup.revision(), plan.planRev);
    db.exec("DROP TRIGGER reject_receipt");
    const saved = await apply(sticker, input);
    assert.deepEqual(await apply(sticker, input), saved);
    await flush();
    assert.equal(frames.filter(type => type === "assistant_settings").length, 1);
    assert.equal(frames.filter(type => type === "assistant_reset").length, 1);
    const receipts = db.prepare("SELECT * FROM plugin_setup_receipts").all();
    assert.equal(receipts.length, 1);
    for (const value of [secret, owner.token, input.requestId]) assert.ok(!JSON.stringify(receipts).includes(value));
  } finally {
    db.close();
  }
});

test("restart returns a committed receipt without repeating its approved probe, but drops unused grants", async t => {
  const { prepare, apply, restart, outbound, second, dbPath, secret } = await fixture(t, true, true);
  const input = approved(await prepare(image, { goal: "configure_and_enable", includeLiveProbe: true }));
  const original = await apply(image, input);
  const unused = approved(await prepare(sticker));
  const after = await restart();
  const before = after.store.pluginSetup.revision();
  assert.deepEqual(await apply(image, input), original);
  await apply(image, input, 409, second.token);
  await apply(sticker, unused, 409);
  assert.equal(after.store.pluginSetup.revision(), before);
  assert.deepEqual(outbound, [baseUrl + "/models"]);
  assertDatabaseSafe(dbPath, secret);
});

test("a failed post-commit publication cannot duplicate a settings write", async t => {
  const { relay, prepare, apply } = await fixture(t);
  const input = approved(await prepare(sticker));
  const before = relay.store.pluginSetup.revision();
  const record = relay.events.record.bind(relay.events);
  let attempts = 0;
  t.mock.method(relay.events, "record", (entry: Parameters<typeof record>[0]) => {
    if (entry.kind === "settings") {
      attempts++;
      throw new Error("event sink offline");
    }
    return record(entry);
  });
  const applied = await apply(sticker, input);
  assert.ok(applied.changed && applied.enabled);
  assert.deepEqual(await apply(sticker, input), applied);
  assert.equal(attempts, 1);
  assert.equal(relay.store.pluginSetup.revision(), before + 1);
});

test("a host failure is a manual recovery hint, never a source of logged paths or credentials", async t => {
  const { host, connect, diagnose, secret } = await fixture(t);
  await connect(host.token, () => new Error(secret));
  const state = await diagnose("computer-use", { deviceId: host.device.id });
  assert.equal(state.needsLocalRuntime, true);
  assert.equal(state.verificationLevel, "unverified");
});

test("manually saved catalog refreshes cannot confer probe evidence or make setup send a request", async t => {
  const { relay, api, secret, outbound, prepare, apply, diagnose, dbPath } = await fixture(t, false, true);
  const config = "plugins/" + image + "/config";
  await api(config, { values: { baseUrl }, secrets: { apiKey: secret } });
  // Await the existing legacy refresh via its own coalescing API, not a second network request.
  await relay.pluginModelCatalog.fetchModels(image);
  assert.deepEqual(outbound, [baseUrl + "/models"]);
  assert.equal((await diagnose(image)).verificationLevel, "static_config");
  assert.equal((await api<AssistantPluginHealth>("plugins/" + image + "/test", {})).verificationLevel, "static_config");
  const result = await apply(image, approved(await prepare(image)));
  assert.ok(result.ok && result.changed && result.enabled);
  assert.equal(result.diagnosis.verificationLevel, "static_config");
  assert.deepEqual(outbound, [baseUrl + "/models"]);
  assertDatabaseSafe(dbPath, secret);
});

test("legacy save cannot move inherited or supplied credentials into public fields or unsealed URLs", async t => {
  const { relay, api, secret, outbound } = await fixture(t);
  const config = "plugins/" + image + "/config";
  const other = randomUUID();
  for (const attempt of [
    { values: { baseUrl: baseUrl + "?api_key=" + other } },
    { values: { model: secret } },
    { values: { model: other, baseUrl }, secrets: { apiKey: other } },
    { values: { apiKey: other } },
  ]) await api(config, attempt, 400);
  assert.deepEqual(relay.config.getPluginConfigRaw(image), { values: {}, secrets: {} });
  assert.deepEqual(outbound, []);
});

test("explicit evidence is scoped to its viewer, device, model and validity window; an unsuccessful recheck supersedes it", async t => {
  const { prepare, apply, api, path, host, diagnose, outbound, second, relay, upstream } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const verify = async () => apply(image, approved(await prepare(image, { goal: "configure_and_enable", includeLiveProbe: true })));
  const result = await verify();
  now++;
  const same = await diagnose(image);
  assert.equal(same.verificationLevel, "live_verified");
  assert.equal(same.checkedAt, result.diagnosis.checkedAt);
  const list = await api<{ health: Record<string, AssistantPluginHealth> }>("plugins/configs");
  assert.equal(list.health[image]?.verificationLevel, "live_verified");
  assert.equal((await diagnose(image, { deviceId: host.device.id })).verificationLevel, "static_config");
  const other = await api<PluginSetupDiagnosis>(path(image, "diagnose"), {}, 200, second.token);
  assert.equal(other.verificationLevel, "static_config");
  assert.deepEqual(outbound, [baseUrl + "/models"]);
  now += PLUGIN_MODEL_CATALOG_STALE_MS;
  assert.equal((await diagnose(image)).verificationLevel, "static_config");
  assert.ok((await verify()).ok);
  const healthy = upstream.answer;
  upstream.answer = async () => Response.json({ data: [] });
  const failed = await verify();
  assert.ok(!failed.ok && failed.enabled && !failed.changed);
  assert.equal((await diagnose(image)).verificationLevel, "static_config");
  upstream.answer = healthy;
  assert.ok((await verify()).ok);
  relay.config.apply({ rev: relay.config.rev(), providers: [{ id: "primary", apiKey: randomUUID() }] }, "Viewer");
  assert.equal((await diagnose(image)).verificationLevel, "static_config");
});
