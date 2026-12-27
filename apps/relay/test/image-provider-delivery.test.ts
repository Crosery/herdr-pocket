import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { test, type TestContext } from "node:test";
import { AssistantPluginRuntime } from "../src/assistant/pluginRuntime.ts";
import { PluginModelCatalogService } from "../src/assistant/pluginModelCatalog.ts";
import { pluginBinding, resolveMediaConfig, trustedAssistantTarget } from "../src/assistant/pluginInheritance.ts";

// One complete PNG, including IHDR, IDAT & IEND. Never send a real user's image.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const uri = "data:image/png;base64," + png.toString("base64");
const image = "image-gen", sticker = "sticker-studio";
const enabled = { [image]: true, [sticker]: true };
const prompt = "保留原构图，背景换成浅色";
const imageModel = "gpt-image-1", chatImageModel = "gemini-3-pro-image-preview";
type Wire = { path: string; headers: IncomingHttpHeaders; bytes: Buffer };
const result = { data: [{ b64_json: png.toString("base64") }] };

async function fixture(t: TestContext) {
  const seen: Wire[] = [];
  const key = randomUUID();
  const upstream = { status: 200, result: result as unknown, location: "" };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seen.push({ path: req.url!, headers: req.headers, bytes: Buffer.concat(chunks) });
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(png);
      return;
    }
    if (upstream.location) res.setHeader("Location", upstream.location);
    res.writeHead(upstream.status, { "Content-Type": "application/json" });
    res.end(typeof upstream.result === "string" ? upstream.result : JSON.stringify(upstream.result));
  });
  server.listen(0, "localhost");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const origin = "http://localhost:" + addr.port;
  const config = { provider: "openai_compat", model: imageModel, baseUrl: origin };
  const credentials: { apiKey: string } = { apiKey: key };
  const runtime = new AssistantPluginRuntime({
    allowTestLoopbackOrigins: new Set([origin]),
    getPluginConfig: id => id === image ? { values: config, secrets: credentials } : { values: {}, secrets: {} },
  });
  t.after(() => runtime.close());
  const run = (input: Record<string, unknown> = {}, name = "image_generate") =>
    runtime.executeTool(name, { prompt, ...input }, enabled);
  return { seen, key, upstream, origin, config, credentials, runtime, run };
}

test("one authorized image POST: normalize only a bare origin, omit rejected fields, deliver real bytes", async t => {
  const f = await fixture(t);
  for (const path of ["", "/v1/", "/tenant/v1", "/tenant/custom"]) {
    f.seen.length = 0;
    f.config.baseUrl = f.origin + path;
    const output = await f.run({ style: "illustration", aspectRatio: "16:9" });
    assert.equal(f.seen.length, 1);
    const actual = f.seen[0]!;
    assert.equal(actual.path, (path.replace(/\/$/, "") || "/v1") + "/images/generations");
    assert.equal(actual.headers.authorization, "Bearer " + f.key);
    const request = JSON.parse(actual.bytes.toString());
    assert.equal(request.model, imageModel);
    assert.ok(request.prompt.includes(prompt));
    for (const field of ["response_format", "aspect_ratio", "style"]) assert.equal(Object.hasOwn(request, field), false);
    const asset = output!.media![0]!;
    assert.equal(asset.mimeType, "image/png");
    assert.deepEqual(Buffer.from(f.runtime.mediaStore.readForDownload(asset.assetId)!.bytes), png);
    assert.equal(asset.width, 1);
    assert.equal(asset.height, 1);
  }
});

test("both explicit edits and reference generations carry intact file bytes, one multipart POST, no path disclosure", async t => {
  const f = await fixture(t);
  const assetId = (await f.run())!.media![0]!.assetId;
  for (const [name, input] of [["image_edit", { assetId }], ["image_generate", { referenceAssetId: assetId }]] as const) {
    f.seen.length = 0;
    await f.run(input, name);
    assert.equal(f.seen.length, 1);
    const wire = f.seen[0]!;
    assert.equal(wire.path, "/v1/images/edits");
    const type = wire.headers["content-type"]!;
    assert.match(type, /^multipart\/form-data;\s*boundary=/i);
    const form = await new Response(new Uint8Array(wire.bytes), { headers: { "content-type": type } }).formData();
    const file = form.get("image");
    assert.ok(file instanceof File);
    assert.equal(file.type, "image/png");
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
    assert.ok(!wire.bytes.includes(assetId) && !wire.bytes.includes(f.key));
    assert.equal(form.get("model"), imageModel);
    assert.equal(form.get("prompt"), prompt);
    assert.equal(form.has("response_format"), false);
  }
});

test("multimodal chat is distinct from native image generation; plain text and arbitrary Markdown are not images", async t => {
  const f = await fixture(t);
  f.config.model = chatImageModel;
  f.config.baseUrl += "/team/v1";
  const imagePart = { type: "image_url", image_url: { url: uri } };
  for (const message of [{ images: [imagePart] }, { content: [{ type: "text", text: "1" }, imagePart] }]) {
    f.upstream.result = { choices: [{ message, finish_reason: "stop" }] };
    const record = (await f.run())!.media![0]!;
    assert.equal(record.mimeType, "image/png");
    assert.equal(f.seen.at(-1)!.path, "/team/v1/chat/completions");
    const body = JSON.parse(f.seen.at(-1)!.bytes.toString());
    assert.deepEqual(new Set(body.modalities), new Set(["text", "image"]));
    assert.equal(body.messages.at(-1).role, "user");
    assert.equal(body.stream, false);
    await f.run({ assetId: record.assetId }, "image_edit");
    const parts = JSON.parse(f.seen.at(-1)!.bytes.toString()).messages.at(-1).content;
    assert.ok(parts.some((p: typeof imagePart) => p.image_url?.url === uri));
  }
  f.seen.length = 0;
  f.upstream.result = { choices: [{ message: { content: "![链接](" + f.origin + "/untrusted)" } }] };
  await assert.rejects(f.run, /图片/);
  assert.equal(f.seen.length, 1);
});

test("native version is added exactly once and image inline parts round-trip; custom endpoints retain JSON", async t => {
  const f = await fixture(t);
  f.config.model = chatImageModel;
  f.config.provider = "gemini";
  f.config.baseUrl += "/team/v1beta/";
  f.upstream.result = { candidates: [{ content: { parts: [{ inline_data: { mime_type: "image/png", data: png.toString("base64") } }] } }] };
  const assetId = (await f.run())!.media![0]!.assetId;
  await f.run({ assetId }, "image_edit");
  for (const { path, headers } of f.seen) {
    assert.equal(path, "/team/v1beta/models/" + chatImageModel + ":generateContent");
    assert.equal(headers["x-goog-api-key"], f.key);
    assert.equal(headers.authorization, undefined);
  }
  const body = JSON.parse(f.seen.at(-1)!.bytes.toString());
  assert.equal(body.contents[0].parts.at(-1).inlineData.data, png.toString("base64"));
  f.config.provider = "custom_http";
  f.config.baseUrl = f.origin + "/custom";
  f.upstream.result = { imageBase64: uri };
  await f.run({ assetId }, "image_edit");
  assert.equal(f.seen.at(-1)!.path, "/custom/edit");
  assert.equal(JSON.parse(f.seen.at(-1)!.bytes.toString()).image, uri);
  await f.run({ referenceAssetId: assetId });
  assert.equal(f.seen.at(-1)!.path, "/custom");
  const custom = JSON.parse(f.seen.at(-1)!.bytes.toString());
  assert.equal(custom.mode, "generate");
  assert.equal(custom.image, uri);
});

test("a redirect to a sibling path cannot replay a paid POST or forward its credential", async t => {
  const f = await fixture(t);
  f.upstream.location = "/different-tenant";
  for (const status of [301, 302, 303, 307, 308]) {
    f.seen.length = 0;
    f.upstream.status = status;
    await assert.rejects(f.run, /重定向/);
    assert.deepEqual(f.seen.map(r => r.path), ["/v1/images/generations"]);
    assert.deepEqual(f.runtime.mediaStore.list({}), []);
  }
});

test("catalog and live probe follow the same versioned, tenant-specific root as generation", async t => {
  const origin = "https://pocket.example.com";
  const apiKey = randomUUID();
  for (const [provider, path, expectedPath] of [
    ["openai_compat", "", "/v1"], ["openai_compat", "/team/v1", "/team/v1"],
    ["gemini", "/v1", "/v1"], ["gemini", "/team", "/team/v1beta"],
    ["gemini", "/team/v1beta", "/team/v1beta"],
  ] as const) {
    const model = provider === "gemini" ? chatImageModel : imageModel;
    const urls: string[] = [];
    const service = new PluginModelCatalogService({
      getPluginConfig: () => ({ values: { baseUrl: origin + path, model, provider }, secrets: { apiKey } }),
      allowTestLoopbackOrigins: new Set([origin]),
      fetchImpl: async (url, init) => {
        assert.equal(init?.method, "GET");
        assert.equal(init?.redirect, "error");
        urls.push(String(url));
        return Response.json({ data: [{ id: model }] });
      },
    });
    t.after(() => service.stop());
    await service.fetchModels(image);
    assert.equal(await service.probeConfiguredModel(image, () => {}), true);
    assert.deepEqual(urls, [origin + expectedPath + "/models", origin + expectedPath + "/models"]);
  }
});

test("short explicit keys do not match incidental JSON or PNG signatures", async t => {
  const f = await fixture(t);
  for (const key of ["PNG", "b64", "a"]) {
    f.credentials.apiKey = key;
    const res = await f.run();
    assert.equal(res!.media![0]!.mimeType, "image/png");
  }
});

test("structured image downloads are unauthenticated; forged MIME, nonimages and truncated output never persist", async t => {
  const f = await fixture(t);
  f.upstream.result = { data: [{ url: f.origin + "/asset.png" }] };
  await f.run();
  assert.equal(f.seen.length, 2);
  assert.equal(f.seen.at(-1)!.headers.authorization, undefined);
  const truncated = png.subarray(0, png.length - 1).toString("base64");
  // Preserve dimensions, frame boundaries and the terminal marker; corrupt just the IDAT check value.
  const badChecksum = Buffer.from(png);
  const dataTag = badChecksum.indexOf("IDAT");
  const checksum = dataTag + "IDAT".length + badChecksum.readUInt32BE(dataTag - Uint32Array.BYTES_PER_ELEMENT);
  badChecksum[checksum] = badChecksum[checksum]! ^ 1;
  for (const payload of [
    { data: [{ b64_json: Buffer.from("fixture").toString("base64") }] },
    { data: [{ b64_json: truncated }] },
    { data: [{ b64_json: badChecksum.toString("base64") }] },
    { data: [{ b64_json: png.toString("base64"), mime_type: "image/jpeg" }] },
    { data: [{ b64_json: uri, mime_type: "image/jpeg" }] },
    { data: [{ b64_json: uri + "!" }] },
    { data: [{ b64_json: uri.replace(/==$/, "=") }] },
    { data: [{ b64_json: Buffer.from("<svg></svg>").toString("base64") }] },
    { error: { message: "denied" }, ...result },
    { status: "in_progress", ...result },
    { data: [{ error: "blocked", ...result.data[0] }] },
    { promptFeedback: { blockReason: "SAFETY" }, ...result },
    { candidates: [{ finishReason: "SAFETY", content: { parts: [{ inlineData: { data: uri } }] } }] },
    { candidates: [{ finishReason: "STOP", content: { parts: [{ thought: true, inlineData: { data: uri } }] } }] },
    { choices: [{ message: { images: [{ image_url: { url: uri } }] }, finish_reason: "content_filter" }] },
  ]) {
    f.upstream.result = payload;
    f.seen.length = 0;
    await assert.rejects(f.run, /图片|图像|结果/);
    assert.equal(f.seen.length, 1);
    assert.equal(f.runtime.mediaStore.list({}).length, 1);
  }
});

test("only specific edit failures inform capability learning; raw provider details never escape", async t => {
  const f = await fixture(t);
  const assetId = (await f.run())!.media![0]!.assetId;
  const confidential = randomUUID();
  for (const [status, error, unsupported] of [
    [400, { code: "unsupported_edit", message: confidential }, true],
    [400, { message: "Model does not support image edits: " + confidential }, true],
    [400, { message: "invalid size for edits: " + confidential }, false],
    [429, { message: "edits not supported " + confidential }, false],
  ] as const) {
    f.upstream.result = { error };
    f.upstream.status = status;
    const check = (expected: boolean) => (err: Error) => {
      assert.equal(err.message.includes(confidential), false);
      assert.equal(err.message.includes("不支持改图"), expected);
      return true;
    };
    await assert.rejects(f.run({ assetId }, "image_edit"), check(unsupported));
    await assert.rejects(f.run(), check(false));
  }
});

test("unknown upstream outcome is never replayed, logged verbatim or treated as a free fallback", async t => {
  const f = await fixture(t);
  const confidential = randomUUID();
  for (const status of [400, 429, 503, 200]) {
    f.seen.length = 0;
    f.upstream.status = status;
    f.upstream.result = confidential + " " + f.key;
    await assert.rejects(f.run, (e: Error) => {
      assert.ok(!e.message.includes(confidential) && !e.message.includes(f.key));
      if (status !== 200) assert.match(e.message, new RegExp("HTTP " + status));
      return true;
    });
    assert.equal(f.seen.length, 1);
  }
  assert.equal(f.runtime.mediaStore.list({}).length, 0);
});

test("sticker static checks and prompt never claim a cloud connection or use an unconfigured dependency", async t => {
  const f = await fixture(t);
  for (const configured of [false, true]) {
    f.credentials.apiKey = configured ? f.key : "";
    const health = await f.runtime.healthCheck(sticker, enabled);
    assert.equal(health.verificationLevel, "local_ready");
    assert.ok(health.ok);
    assert.ok(health.optionalEnhancement?.mayIncurCost);
    const hint = f.runtime.promptHints(enabled).join(" ");
    assert.doesNotMatch(health.message + hint, /已联动|已连通|AI 生图已就绪/);
    assert.match(health.message, configured ? /未联网|未验证/ : /未配|未填写/);
    assert.equal(f.seen.length, 0);
  }
  f.credentials.apiKey = "";
  const local = await f.run({ emotion: "完成" }, "sticker_create");
  assert.equal(local!.data!.backend, "local-svg-fallback");
  assert.equal(f.seen.length, 0);
});

test("inherited endpoint guard follows the configured operation and model, never a model chosen by the caller", async t => {
  const key = randomUUID();
  const requests: string[] = [];
  const target = { provider: "primary", protocol: "openai" as const, baseUrl: "https://pocket.example.com", apiKey: key, model: chatImageModel };
  const config = () => resolveMediaConfig(image, { values: {}, secrets: {} }, trustedAssistantTarget(target, pluginBinding(target)));
  const runtime = new AssistantPluginRuntime({
    getPluginConfig: id => id === image ? config() : { values: {}, secrets: {} },
    allowTestLoopbackOrigins: new Set([target.baseUrl]),
    fetchImpl: async (url, init) => {
      requests.push(String(url));
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + key);
      return Response.json({ choices: [{ message: { images: [{ image_url: { url: uri } }] } }] });
    },
  });
  t.after(() => runtime.close());
  await assert.rejects(() => runtime.executeTool("image_generate", { prompt, model: imageModel }, enabled), /模型/);
  assert.deepEqual(requests, []);
  await runtime.executeTool("image_generate", { prompt }, enabled);
  assert.deepEqual(requests, [target.baseUrl + "/v1/chat/completions"]);
});
