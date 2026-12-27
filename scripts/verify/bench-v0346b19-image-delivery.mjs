// The paired viewer, tool dispatcher, SDK, media store, event stream, database
// and both HTTP hops are real. Only model decisions and image bytes are scripted.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Relay } from "../../apps/relay/src/server.ts";
import { makeLlm } from "../../apps/relay/src/assistant/llm.ts";
import { ASSISTANT_MEDIA_PREFIX, ASSISTANT_MEDIA_ASSET_ID_RE } from "../../packages/protocol/src/index.ts";
import { IMAGE_REQUEST_TIMEOUT_MS } from "../../plugins/assistant/image-gen/imageWire.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const apiHost = "https://pocket.example.com";
const pluginId = "image-gen";
const generation = "请生成一张淡粉色的正方形图片";
const edit = "保留构图，把上一张图的背景换成夜色";
const claimed = "已经画好并附在消息里了。";
const viewerName = "查看端";
const chatPath = "/v1/chat/completions";

export async function imageFixture(t, raster = png) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-picture-"));
  const key = randomUUID();
  const calls = [], events = [], chats = [], errors = [];
  let decision;
  let answered = false;
  const serve = async (req, res) => {
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const bytes = Buffer.concat(chunks);
    if (req.url === chatPath) {
      assert.ok(!bytes.includes(key));
      const body = JSON.parse(bytes);
      const names = body.tools?.map(tool => tool.function.name) ?? [];
      const editTool = body.tools?.find(tool => tool.function.name === "image_edit");
      chats.push({ names, first: !answered, knowsSource: Boolean(editTool?.function.description.includes("已选定")),
        hasSourceId: decision.assetId ? bytes.includes(decision.assetId) : false, rawImage: bytes.includes(raster.toString("base64")) });
      const delta = (delta, finish_reason) => res.write("data: " + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (!answered) {
        answered = true;
        const name = decision.proposedTool ?? (decision.assetId || decision.upload ? "image_edit" : "image_generate");
        if (!decision.unrequested) assert.ok(names.includes(name), "user did not receive the appropriate image tool");
        // The model is not given an asset id out-of-band. The server must select
        // the exact original and reject attempts to substitute an unrelated source.
        const args = { prompt: decision.text, ...decision.extra };
        const tool = { name, arguments: JSON.stringify(args) };
        delta({ tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: tool }] });
        delta({}, "tool_calls");
      } else {
        delta({ content: claimed }, "stop");
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    assert.equal(req.method, "POST");
    assert.ok(req.headers.authorization === "Bearer " + key);
    assert.ok(!bytes.includes(key));
    calls.push(req.url);
    if (decision.assetId || decision.upload) {
      assert.equal(req.url, "/v1/images/edits");
      const headers = { "content-type": req.headers["content-type"] };
      const body = await new Response(bytes, { headers }).formData();
      const file = body.get("image");
      assert.equal(file.type, "image/png");
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), raster);
      assert.ok(body.get("prompt").includes(decision.text));
      assert.equal(body.has("response_format"), false);
    } else {
      assert.equal(req.url, "/v1/images/generations");
      const body = JSON.parse(bytes);
      assert.ok(body.prompt.includes(decision.text));
      assert.ok(!("response_format" in body));
    }
    res.setHeader("Content-Type", "application/json");
    const payload = decision.damaged ? raster.subarray(0, raster.length - 1) : decision.output ?? raster;
    res.end(JSON.stringify({ data: [{ b64_json: payload.toString("base64") }] }));
  };
  const upstream = createServer((req, res) => {
    void serve(req, res).catch(err => { errors.push(err); res.statusCode = 400; res.end(); });
  });
  upstream.listen(0, "localhost");
  await once(upstream, "listening");
  const local = "http://localhost:" + upstream.address().port;
  const dbPath = join(dir, "relay.db");
  const settings = {
    dbPath, adminToken: randomUUID(), releasePollIntervalMs: 0, autoSyncUiBundles: false,
    pluginModelSyncIntervalMs: 0, log: line => events.push(line),
    // No stored plugin secrets: the trusted primary target is reused, never copied into plugin settings.
    assistant: { targets: [{ provider: "primary", protocol: "openai", baseUrl: apiHost, model: "chat", apiKey: key }] },
    llm: makeLlm({ targets: [{ provider: "fixture", protocol: "openai", baseUrl: local + "/v1", model: "chat" }] }),
    pluginTestTransport: {
      origins: new Set([apiHost]),
      fetchImpl: async (raw, init) => {
        const url = new URL(raw);
        assert.equal(url.origin, apiHost);
        assert.equal(init.redirect, "manual");
        return fetch(local + url.pathname + url.search, init);
      },
    },
  };
  let relay;
  let base;
  const open = async () => {
    relay = new Relay(settings);
    base = "http://localhost:" + await relay.listen(0, "localhost");
  };
  t.after(async () => {
    upstream.closeAllConnections();
    upstream.close();
    await relay?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await open();
  const viewer = relay.store.createDevice({ kind: "viewer", name: viewerName });
  async function api(path, body) {
    const reply = await fetch(base + path, {
      method: body ? "POST" : "GET", headers: { authorization: "Bearer " + viewer.token, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined, signal: t.signal,
    });
    assert.equal(reply.status, 200, path);
    if (path.startsWith(ASSISTANT_MEDIA_PREFIX + "/")) {
      assert.equal(reply.headers.get("content-type"), "image/png");
      return Buffer.from(await reply.arrayBuffer());
    }
    const text = await reply.text();
    assert.ok(!text.includes(key));
    return JSON.parse(text);
  }
  await api("/v1/assistant/settings", { plugins: { [pluginId]: true } });
  assert.ok(relay.config.getEffectivePluginConfig(pluginId).inheritedFromAssistant);
  const latest = async () => (await api("/v1/assistant")).items.findLast(i => i.role === "assistant");
  function begin(plan) {
    decision = plan;
    answered = false;
  }
  async function ask(plan) {
    begin(plan);
    const before = await latest();
    const body = { text: plan.confirmation ?? plan.text };
    if (plan.upload && !plan.confirmation) body.images = [plan.upload];
    await api("/v1/assistant/messages", body);
    await relay.assistant.chain;
    await new Promise(resolve => setImmediate(resolve)); // deferred turn telemetry
    if (errors.length) throw errors[0];
    const msg = await latest();
    assert.ok(msg?.id && msg.id !== before?.id);
    assert.ok(!events.join(" ").includes(key));
    return msg;
  }
  return {
    api, latest, ask, calls, chats, errors, begin, viewer, get base() { return base; }, get relay() { return relay; },
    async reopen() { await relay.close(); await open(); },
  };
}

async function verifyReceipt(f, message) {
  assert.ok(!message.error && !message.streaming);
  assert.equal(message.attachments?.length, 1, "an assistant claim is not proof of delivery");
  const [att] = message.attachments;
  assert.match(att.id, ASSISTANT_MEDIA_ASSET_ID_RE);
  assert.equal(att.url, ASSISTANT_MEDIA_PREFIX + "/" + att.id);
  assert.equal(att.mime, "image/png");
  assert.equal(att.size, png.length);
  assert.deepEqual(await f.api(att.url), png);
  const anonymous = await fetch(f.base + att.url);
  assert.equal(anonymous.status, 401);
  return att.id;
}

if (import.meta.main) {
  test("a model cannot start paid generation behind a request for writing advice",
    { timeout: IMAGE_REQUEST_TIMEOUT_MS }, async t => {
      const f = await imageFixture(t);
      const reply = await f.ask({ text: "帮我润色一段绘画提示词，不需要真的生图。", unrequested: true });
      assert.ok(f.chats.some(c => c.first), "the chat model actually tried the unsolicited tool");
      assert.deepEqual(f.calls, [], "a model proposal cannot confer permission to contact the provider");
      assert.ok(!reply.attachments?.length);
      assert.match(reply.text, /未提交图片服务/);
      assert.doesNotMatch(reply.text, /已经画好/);
      assert.ok(f.chats.every(c => !c.names.includes("image_generate") && !c.names.includes("image_edit")));
    });

  test("a chat sticker cannot silently add a second paid image operation through a plugin dependency",
    { timeout: IMAGE_REQUEST_TIMEOUT_MS }, async t => {
      const f = await imageFixture(t);
      await f.api("/v1/assistant/settings", { plugins: { [pluginId]: true, "sticker-studio": true } });
      const reply = await f.ask({
        text: "做一枚开心的本地矢量表情包", proposedTool: "sticker_create", extra: { emotion: "开心" },
      });
      assert.deepEqual(f.calls, []);
      assert.ok(f.chats.some(c => c.first && c.names.includes("sticker_create")));
      assert.equal(reply.attachments?.[0]?.kind, "sticker");
      assert.equal(reply.attachments[0].mime, "image/svg+xml");
    });

  test("direct chat: generate → original file edit → reopen after relay restart with authenticated media retrieval",
    { timeout: IMAGE_REQUEST_TIMEOUT_MS }, async t => {
      const f = await imageFixture(t);
      const first = await f.ask({ text: generation });
      const assetId = await verifyReceipt(f, first);
      const second = await f.ask({ text: edit, assetId });
      const finalId = await verifyReceipt(f, second);
      assert.notEqual(finalId, assetId);
      assert.deepEqual(f.calls, ["/v1/images/generations", "/v1/images/edits"]);
      const selection = f.chats.filter(c => c.first).at(-1);
      assert.equal(selection.knowsSource, true, "the model must know the source before asking to edit it");
      assert.equal(selection.hasSourceId || selection.rawImage, false);
      assert.equal(f.relay.config.getPluginConfigRaw(pluginId).secrets.apiKey, undefined);
      await f.reopen();
      const saved = await f.latest();
      assert.equal(saved.id, second.id);
      assert.equal(await verifyReceipt(f, saved), finalId);
      assert.deepEqual(f.calls, ["/v1/images/generations", "/v1/images/edits"]);
    });

  test("truncated generation cannot become a completion claim or a full-score turn",
    { timeout: IMAGE_REQUEST_TIMEOUT_MS }, async t => {
      const f = await imageFixture(t);
      const msg = await f.ask({ text: generation, damaged: true });
      assert.deepEqual(f.calls, ["/v1/images/generations"]);
      assert.equal(msg.attachments?.length ?? 0, 0);
      assert.doesNotMatch(msg.text, /已经画好/);
      assert.match(msg.text, /未收到|未完成|没能|没有生成/);
      assert.ok(msg.traceSteps.some(step => step.status === "error"));
      const rows = f.relay.events.query({ kind: "assistant.turn" });
      const metric = rows.findLast(row => row.data?.metric === "reply_style");
      assert.equal(metric?.data.outcome, "failed_step");
      assert.equal(metric.data.styleScore, undefined);
    });

  test("direct upload: no transfer before review, no model-selected replacement and no second billing",
    { timeout: IMAGE_REQUEST_TIMEOUT_MS }, async t => {
      const f = await imageFixture(t);
      const plan = { text: "请把这张图的背景换成深蓝色", upload: { name: "source.png", mime: "image/png", data: png.toString("base64") } };
      const pending = await f.ask(plan);
      assert.match(pending.text, /确认改图/);
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.chats, []);
      const confirmed = { ...plan, confirmation: "确认改图" };
      const reply = await f.ask(confirmed);
      await verifyReceipt(f, reply);
      assert.equal(f.chats[0].knowsSource, true);
      assert.ok(f.chats.every(c => !c.rawImage));
      assert.deepEqual(f.calls, ["/v1/images/edits"]);
      await f.ask(confirmed);
      assert.deepEqual(f.calls, ["/v1/images/edits"]);
      await f.ask(plan);
      const switched = await f.ask({ ...confirmed, extra: { imageUrl: apiHost + "/other" } });
      assert.equal(switched.attachments?.length ?? 0, 0);
      assert.deepEqual(f.calls, ["/v1/images/edits"]);
    });
}
