/**
 * Permanent P0 Relay verification suite for Track 4 (`TICK-B17-PLUGIN-DYNAMIC-MODELS-AND-LEARNING`):
 * - OpenAI-compat & Gemini live `/models` fetch with draft AND saved sealed credentials
 * - Origin isolation when draft changes `baseUrl` origin (never inherits old saved API key)
 * - Adversarial SSRF rejection (`127.0.0.1`, `169.254.169.254`, private DNS, HTTP 302 redirect, >2MiB cap)
 * - Zero API key leakage in errors, fingerprints, catalog, or learning records
 * - Background SWR sync detecting `addedIds` / `removedIds` + proactive capability profiling + deduped `MemoryMeshStore` upsert
 * - Continuous usage-driven learning hooked into `AssistantPluginRuntime.executeTool` (5 calls across 2 models)
 * - Hard `<= 900` char prompt budget under 200-model stress + full Relay REST routes (`/models`, `/learning`, `/config`)
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  PLUGIN_MODEL_CATALOG_STALE_MS,
  PLUGIN_MODEL_FETCH_MAX_BYTES,
  PLUGIN_MODEL_LEARNING_PROMPT_MAX_CHARS,
  pluginCapabilityMemoryTopicKey,
} from "@herdr-pocket/protocol";
import { Sealer } from "../src/assistant/configstore.ts";
import { PluginCapabilityLearner } from "../src/assistant/pluginCapabilityLearner.ts";
import { PluginModelCatalogService } from "../src/assistant/pluginModelCatalog.ts";
import { AssistantPluginRuntime } from "../src/assistant/pluginRuntime.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const VALID_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const tempDirs: string[] = [];
const openServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function readBodyJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function startLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return { server, origin: `http://127.0.0.1:${addr.port}` };
}

after(async () => {
  for (const srv of openServers) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Track 4: Dynamic Plugin Model Catalog, SWR Sync & Usage-Driven Capability Learning", () => {
  test("OpenAI-compat & Gemini live fetch (draft + saved), modality ranking, custom model retention, and origin isolation", async () => {
    const seenOpenAiAuth: string[] = [];
    const seenGeminiKeys: string[] = [];
    const seenGeminiUrls: string[] = [];

    const mockUpstream = await startLocalServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/v1/models") {
        seenOpenAiAuth.push(String(req.headers.authorization ?? ""));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "text-embedding-3-small" },
              { id: "custom-gateway-v2" },
              { id: "flux-1.1-pro" },
              { id: "gpt-image-1" },
              { id: "imagen-3.0-generate-002" },
            ],
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1beta/models") {
        seenGeminiKeys.push(String(req.headers["x-goog-api-key"] ?? ""));
        seenGeminiUrls.push(req.url ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "models/imagen-3.0-generate-002",
                displayName: "Imagen 3",
                supportedGenerationMethods: ["predict"],
              },
              {
                name: "models/gemini-2.5-flash-image",
                displayName: "Gemini 2.5 Flash Image",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-2.5-pro",
                displayName: "Gemini 2.5 Pro",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const dir = makeTempDir("hp-dyn-models-fetch-");
    const store = new Store(join(dir, "t.db"));
    const savedKey = "sk-saved-secret-xyz-9999";
    const draftKey = "sk-draft-secret-abc-7777";
    const geminiKey = "AIzaSy-test-gemini-key-8888";

    const savedConfigs: Record<string, { values: Record<string, string | number | boolean>; secrets: Record<string, string> }> = {
      "image-gen": {
        values: { provider: "openai_compat", baseUrl: `${mockUpstream.origin}/v1`, model: "gpt-image-1" },
        secrets: { apiKey: savedKey },
      },
    };

    const svc = new PluginModelCatalogService({
      store,
      getPluginConfig: (id) => savedConfigs[id] ?? { values: {}, secrets: {} },
      allowTestLoopbackOrigins: new Set([mockUpstream.origin]),
    });

    try {
      // 1) Draft fetch before save overrides saved key cleanly
      const snapDraft = await svc.fetchModels("image-gen", {
        draft: {
          values: { provider: "openai_compat", baseUrl: `${mockUpstream.origin}/v1` },
          secrets: { apiKey: draftKey },
        },
        force: true,
      });
      assert.equal(seenOpenAiAuth[0], `Bearer ${draftKey}`);
      assert.equal(snapDraft.models.length, 5);
      // Image models ranked before non-matching custom/embedding models
      assert.equal(snapDraft.models[0]!.id, "gpt-image-1");
      assert.equal(snapDraft.models[0]!.modalityMatch, true);
      const customOpt = snapDraft.models.find((m) => m.id === "custom-gateway-v2");
      assert.ok(customOpt, "Custom gateway model must NEVER be hidden from snapshot");
      assert.equal(customOpt.modalityMatch, false);
      // Zero secret leakage in snapshot JSON
      const serialized = JSON.stringify(snapDraft);
      assert.equal(serialized.includes(draftKey), false);
      assert.equal(serialized.includes(savedKey), false);

      // 2) Saved credentials fetch
      const snapSaved = await svc.fetchModels("image-gen", { force: true });
      assert.equal(seenOpenAiAuth[1], `Bearer ${savedKey}`);
      assert.equal(snapSaved.models.length, 5);

      // 3) Gemini draft fetch uses x-goog-api-key header (NEVER puts key in URL)
      const snapGemini = await svc.fetchModels("image-gen", {
        draft: {
          values: { provider: "gemini", baseUrl: `${mockUpstream.origin}/v1beta` },
          secrets: { apiKey: geminiKey },
        },
        force: true,
      });
      assert.equal(seenGeminiKeys[0], geminiKey);
      assert.equal(seenGeminiUrls[0]!.includes(geminiKey), false, "API key must NEVER appear in request URL");
      assert.ok(snapGemini.models.some((m) => m.id === "imagen-3.0-generate-002" && m.modalityMatch === true));
      assert.ok(snapGemini.models.some((m) => m.id === "gemini-2.5-flash-image" && m.modalityMatch === true));
      assert.equal(JSON.stringify(snapGemini).includes(geminiKey), false);

      // 4) Origin isolation: draft changing baseUrl origin MUST NOT inherit saved API key
      await assert.rejects(
        () =>
          svc.fetchModels("image-gen", {
            draft: { values: { provider: "openai_compat", baseUrl: "https://evil.example.com/v1" } },
            force: true,
          }),
        /API 密钥/,
      );
    } finally {
      svc.stop();
      store.close();
    }
  });

  test("Adversarial security: blocks SSRF (127.0.0.1, 169.254.169.254, private DNS, redirect), enforces 2MiB cap, and redacts leaked secrets", async () => {
    const secretSentinel = "sk-ultra-secret-token-445566";
    const bigPayload = `{"data":[{"id":"${"x".repeat(PLUGIN_MODEL_FETCH_MAX_BYTES + 2048)}"}]}`;

    const badSrv = await startLocalServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/redirect/models") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
        res.end();
        return;
      }
      if (url.pathname === "/bomb/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(bigPayload);
        return;
      }
      if (url.pathname === "/leak/models") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`upstream crashed echoing ${secretSentinel} and ${encodeURIComponent(secretSentinel)}`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = makeTempDir("hp-dyn-models-sec-");
    const store = new Store(join(dir, "t.db"));

    // Strict SSRF instance (ZERO loopback allowlist)
    const strictSvc = new PluginModelCatalogService({
      store,
      getPluginConfig: () => ({ values: {}, secrets: {} }),
      lookup: async (host) => {
        if (host === "rebind.example.com") return [{ address: "10.0.0.42", family: 4 }];
        return [{ address: "93.184.216.34", family: 4 }];
      },
    });

    // Loopback-allowed instance for testing redirect, 2MiB bomb, and secret redaction against real local HTTP
    const localSvc = new PluginModelCatalogService({
      store,
      getPluginConfig: () => ({ values: {}, secrets: {} }),
      allowTestLoopbackOrigins: new Set([badSrv.origin]),
    });

    try {
      await assert.rejects(
        () =>
          strictSvc.fetchModels("image-gen", {
            draft: { values: { baseUrl: "http://127.0.0.1:9999/v1" }, secrets: { apiKey: secretSentinel } },
            force: true,
          }),
        /安全限制|内网|保留/,
      );
      await assert.rejects(
        () =>
          strictSvc.fetchModels("image-gen", {
            draft: { values: { baseUrl: "http://169.254.169.254/latest" }, secrets: { apiKey: secretSentinel } },
            force: true,
          }),
        /安全限制|内网|保留/,
      );
      await assert.rejects(
        () =>
          strictSvc.fetchModels("image-gen", {
            draft: { values: { baseUrl: "https://rebind.example.com/v1" }, secrets: { apiKey: secretSentinel } },
            force: true,
          }),
        /安全限制|内网|保留/,
      );

      // Redirect rejection
      await assert.rejects(
        () =>
          localSvc.fetchModels("image-gen", {
            draft: { values: { baseUrl: `${badSrv.origin}/redirect` }, secrets: { apiKey: secretSentinel } },
            force: true,
          }),
        /禁止 HTTP 重定向/,
      );

      // >2 MiB response bomb rejection
      await assert.rejects(
        () =>
          localSvc.fetchModels("image-gen", {
            draft: { values: { baseUrl: `${badSrv.origin}/bomb` }, secrets: { apiKey: secretSentinel } },
            force: true,
          }),
        /超过大小限制/,
      );

      // Secret redaction in upstream 500 error body
      let caughtMsg = "";
      try {
        await localSvc.fetchModels("image-gen", {
          draft: { values: { baseUrl: `${badSrv.origin}/leak` }, secrets: { apiKey: secretSentinel } },
          force: true,
        });
      } catch (err) {
        caughtMsg = err instanceof Error ? err.message : String(err);
      }
      assert.ok(caughtMsg.includes("[REDACTED]"), "Secret must be redacted in error message");
      assert.equal(caughtMsg.includes(secretSentinel), false, "Raw API key must NEVER leak in error");
      assert.equal(caughtMsg.includes(encodeURIComponent(secretSentinel)), false);
    } finally {
      strictSvc.stop();
      localSvc.stop();
      store.close();
    }
  });

  test("SWR sync detects addedIds/removedIds -> proactive capability profiling + deduped MemoryMeshStore upsert", async () => {
    let phase = 1;
    const srv = await startLocalServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        const ids =
          phase === 1
            ? ["gpt-image-1", "flux-1.1-pro"]
            : ["gpt-image-1", "imagen-3.0-generate-002", "nano-banana-pro"];
        res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = makeTempDir("hp-dyn-models-swr-");
    const store = new Store(join(dir, "t.db"));
    const sealer = new Sealer(null);
    const memoryStore = store.memoryMesh(sealer);

    let fakeNow = 1_750_000_000_000;
    const learner = new PluginCapabilityLearner({
      store,
      memoryStore,
      getDefaultModel: () => "gpt-image-1",
      now: () => fakeNow,
    });
    const catalogSvc = new PluginModelCatalogService({
      store,
      getPluginConfig: () => ({
        values: { provider: "openai_compat", baseUrl: `${srv.origin}/v1`, model: "gpt-image-1" },
        secrets: { apiKey: "sk-swr-sync-secret" },
      }),
      getEnabledPlugins: () => ({ "image-gen": true }),
      allowTestLoopbackOrigins: new Set([srv.origin]),
      now: () => fakeNow,
      onCatalogUpdated: (snapshot) => {
        learner.profilePluginCatalog(snapshot.pluginId, snapshot);
      },
    });

    try {
      // Phase 1: initial sync
      await catalogSvc.runBackgroundSyncCycle();
      const snap1 = catalogSvc.getCatalog("image-gen");
      assert.ok(snap1);
      assert.deepEqual([...snap1.addedIds].sort(), ["flux-1.1-pro", "gpt-image-1"]);
      assert.deepEqual(snap1.removedIds, []);

      const topicKey = pluginCapabilityMemoryTopicKey("image-gen");
      const mems1 = memoryStore.list({ limit: 50 }).nodes.filter((n) => n.topicKey === topicKey);
      assert.equal(mems1.length, 1, "Must create exactly 1 deduped capability memory node");
      assert.match(mems1[0]!.fact, /gpt-image-1/);
      assert.match(mems1[0]!.fact, /flux-1\.1-pro/);

      // Phase 2: upstream adds 2 models and removes flux-1.1-pro; advance clock past stale threshold
      phase = 2;
      fakeNow += PLUGIN_MODEL_CATALOG_STALE_MS + 1_000;
      await catalogSvc.runBackgroundSyncCycle();

      const snap2 = catalogSvc.getCatalog("image-gen");
      assert.ok(snap2);
      assert.deepEqual([...snap2.addedIds].sort(), ["imagen-3.0-generate-002", "nano-banana-pro"]);
      assert.deepEqual(snap2.removedIds, ["flux-1.1-pro"]);

      const mems2 = memoryStore.list({ limit: 50 }).nodes.filter((n) => n.topicKey === topicKey);
      assert.equal(mems2.length, 1, "Repeat upstream diff must update in-place without duplicating memory nodes");
      assert.match(mems2[0]!.fact, /imagen-3\.0-generate-002/);
      assert.match(mems2[0]!.fact, /nano-banana-pro/);
    } finally {
      catalogSvc.stop();
      store.close();
    }
  });

  test("Usage-driven learning via real AssistantPluginRuntime.executeTool (5 calls across 2 models) + <=900 char prompt budget", async () => {
    const imgSrv = await startLocalServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/images/generations") {
        await readBodyJson(req);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: VALID_1X1_PNG_BASE64 }] }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/images/edits") {
        const body = await readBodyJson(req);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `model ${String(body.model)} edits not supported` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = makeTempDir("hp-dyn-models-learn-");
    const store = new Store(join(dir, "t.db"));
    const sealer = new Sealer(null);
    const memoryStore = store.memoryMesh(sealer);
    const learner = new PluginCapabilityLearner({
      store,
      memoryStore,
      getDefaultModel: () => "flux-1.1-pro",
    });

    const runtime = new AssistantPluginRuntime({
      store,
      getPluginConfig: () => ({
        values: { provider: "openai_compat", baseUrl: `${imgSrv.origin}/v1`, model: "gpt-image-1" },
        secrets: { apiKey: "sk-learn-loop-secret-1234" },
      }),
      allowTestLoopbackOrigins: new Set([imgSrv.origin]),
      onToolOutcome: (ev) => {
        learner.recordPluginToolOutcome(ev);
      },
    });

    try {
      const enabled = { "image-gen": true };
      const privatePromptSentinel = "SUPER_PRIVATE_USER_PROMPT_9911";

      // 3 fast successes on flux-1.1-pro
      const r1 = await runtime.executeTool(
        "image_generate",
        { prompt: `${privatePromptSentinel} sunset poster`, style: "poster", model: "flux-1.1-pro" },
        enabled,
      );
      assert.ok(r1?.media?.[0]?.assetId);
      const assetId = r1.media[0].assetId;

      await runtime.executeTool("image_generate", { prompt: "cute sheep", model: "flux-1.1-pro" }, enabled);
      await runtime.executeTool("image_generate", { prompt: "coffee cup", model: "flux-1.1-pro" }, enabled);

      // 2 failures on gpt-image-1 image_edit
      await assert.rejects(
        () => runtime.executeTool("image_edit", { assetId, prompt: `${privatePromptSentinel} edit`, model: "gpt-image-1" }, enabled),
        /HTTP 400/,
      );
      await assert.rejects(
        () => runtime.executeTool("image_edit", { assetId, prompt: "edit background", model: "gpt-image-1" }, enabled),
        /HTTP 400/,
      );

      const learning = learner.getPluginLearning("image-gen");
      const fluxUsage = learning.usage.find((u) => u.modelId === "flux-1.1-pro");
      const gptUsage = learning.usage.find((u) => u.modelId === "gpt-image-1");

      assert.ok(fluxUsage);
      assert.equal(fluxUsage.totalCalls, 3);
      assert.equal(fluxUsage.okCalls, 3);
      assert.equal(fluxUsage.failCalls, 0);
      assert.ok(fluxUsage.bestScenarios.includes("text2image"));
      assert.ok(fluxUsage.bestScenarios.includes("poster"));
      assert.deepEqual(fluxUsage.avoidScenarios, []);
      assert.match(fluxUsage.learnedNoteZh, /实测 3\/3 成功/);

      assert.ok(gptUsage);
      assert.equal(gptUsage.totalCalls, 2);
      assert.equal(gptUsage.okCalls, 0);
      assert.equal(gptUsage.failCalls, 2);
      assert.equal(gptUsage.lastErrorKind, "unsupported_edit");
      assert.ok(gptUsage.avoidScenarios.includes("image_edit"));
      assert.match(gptUsage.learnedNoteZh, /暂避改图/);
      assert.match(gptUsage.learnedNoteZh, /不支持改图/);

      // Privacy & secret sanitization: zero user prompt or API key persisted
      const rawPersisted = JSON.stringify(store.getSetting("assistant.pluginModelLearning.v1"));
      assert.equal(rawPersisted.includes(privatePromptSentinel), false, "Raw user prompt must NEVER be persisted in learning store");
      assert.equal(rawPersisted.includes("sk-learn-loop-secret-1234"), false, "API key must NEVER be persisted in learning store");

      // MemoryStore updated cleanly (still 1 deduped node)
      const mems = memoryStore.list({ limit: 50 }).nodes.filter((n) => n.topicKey === pluginCapabilityMemoryTopicKey("image-gen"));
      assert.equal(mems.length, 1);
      assert.match(mems[0]!.fact, /flux-1\.1-pro/);
      assert.match(mems[0]!.fact, /暂避改图/);

      // Prompt context: empty when plugin disabled; bounded & informative when enabled
      assert.equal(learner.buildLearnedPluginModelsContext({ "image-gen": false }), "");
      const ctx = learner.buildLearnedPluginModelsContext({ "image-gen": true });
      assert.ok(ctx.length > 0 && ctx.length <= PLUGIN_MODEL_LEARNING_PROMPT_MAX_CHARS);
      assert.match(ctx, /flux-1\.1-pro/);

      // Stress test prompt budget with 200 models across all 3 dynamic-model plugins
      const bigModels = Array.from({ length: 200 }, (_, i) => ({
        id: `super-long-custom-upstream-model-identifier-number-${i}`,
        label: `Model ${i}`,
        modality: "image" as const,
        capabilities: ["text2image"],
        strengthsZh: "长描述测试能力画像用于验证严格提示词预算截断不超限",
        bestFor: ["中文海报", "写实摄影", "精细改图"],
        source: "upstream" as const,
        addedAt: Date.now(),
      }));
      for (const pid of ["image-gen", "video-gen", "audio-tts"] as const) {
        learner.profilePluginCatalog(pid, {
          pluginId: pid,
          provider: "openai_compat",
          endpointFingerprint: `fp-${pid}`,
          models: bigModels,
          fetchedAt: Date.now(),
          nextRefreshAt: Date.now() + PLUGIN_MODEL_CATALOG_STALE_MS,
          addedIds: [],
          removedIds: [],
        });
      }
      const stressCtx = learner.buildLearnedPluginModelsContext({
        "image-gen": true,
        "video-gen": true,
        "audio-tts": true,
      });
      assert.ok(
        stressCtx.length > 0 && stressCtx.length <= PLUGIN_MODEL_LEARNING_PROMPT_MAX_CHARS,
        `Expected <= ${PLUGIN_MODEL_LEARNING_PROMPT_MAX_CHARS} chars, got ${stressCtx.length}`,
      );

      // Reset clears empirical usage stats cleanly
      const afterReset = learner.resetPluginLearning("image-gen");
      assert.deepEqual(afterReset.usage, []);
    } finally {
      runtime.close();
      store.close();
    }
  });

  test("Full Relay REST endpoints: GET/POST /models, GET/DELETE /learning, and automatic refresh on /config save", async () => {
    let modelFetchCount = 0;
    const upstreamSrv = await startLocalServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/v1/models") {
        modelFetchCount += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "gpt-image-1" },
              { id: "imagen-3.0-generate-002" },
              { id: "flux-1.1-pro" },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = makeTempDir("hp-relay-plugin-models-http-");
    const adminToken = "admin-tok-track4-test";
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken,
      log: () => {},
      pluginModelLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      pluginModelFetchImpl: async (input, init) => {
        const u = new URL(String(input));
        return fetch(`${upstreamSrv.origin}${u.pathname}${u.search}`, {
          method: init?.method ?? "GET",
          headers: init?.headers,
        });
      },
      pluginModelSyncIntervalMs: 60 * 60 * 1000,
    });
    const boundPort = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${boundPort}`;
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    try {
      // Unknown plugin -> 404
      const res404 = await fetch(`${base}/v1/assistant/plugins/not-a-dynamic-plugin/models`, { headers });
      assert.equal(res404.status, 404);

      // Initial GET -> empty catalog + stale=true
      const resGet0 = await fetch(`${base}/v1/assistant/plugins/image-gen/models`, { headers });
      assert.equal(resGet0.status, 200);
      const body0 = (await resGet0.json()) as { catalog: unknown; stale: boolean };
      assert.equal(body0.catalog, null);
      assert.equal(body0.stale, true);

      // POST /models with draft credentials -> live fetches + profiles
      const resPost = await fetch(`${base}/v1/assistant/plugins/image-gen/models`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1" },
          secrets: { apiKey: "sk-relay-rest-draft-key" },
        }),
      });
      assert.equal(resPost.status, 200);
      const bodyPost = (await resPost.json()) as {
        catalog: { models: Array<{ id: string }> };
        profiles: Array<{ modelId: string }>;
      };
      assert.equal(bodyPost.catalog.models.length, 3);
      assert.equal(bodyPost.profiles.length, 3);

      // GET /learning -> returns profiled models + memoryTopicKey
      const resLearn = await fetch(`${base}/v1/assistant/plugins/image-gen/learning`, { headers });
      assert.equal(resLearn.status, 200);
      const bodyLearn = (await resLearn.json()) as { profiles: unknown[]; memoryTopicKey: string };
      assert.equal(bodyLearn.profiles.length, 3);
      assert.equal(bodyLearn.memoryTopicKey, "plugin-cap:image-gen");

      // Record one empirical outcome, then DELETE /learning clears it
      relay.pluginCapabilityLearner.recordPluginToolOutcome({
        pluginId: "image-gen",
        toolName: "image_generate",
        modelId: "flux-1.1-pro",
        ok: true,
        latencyMs: 1400,
      });
      const resDel = await fetch(`${base}/v1/assistant/plugins/image-gen/learning`, {
        method: "DELETE",
        headers,
      });
      assert.equal(resDel.status, 200);
      const bodyDel = (await resDel.json()) as { ok: boolean; usage: unknown[] };
      assert.equal(bodyDel.ok, true);
      assert.deepEqual(bodyDel.usage, []);

      // POST /config triggers non-blocking catalog refresh automatically
      const beforeCfgFetches = modelFetchCount;
      const resCfg = await fetch(`${base}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1", model: "flux-1.1-pro" },
          secrets: { apiKey: "sk-relay-rest-saved-key" },
        }),
      });
      assert.equal(resCfg.status, 200);
      const deadline = Date.now() + 3_000;
      while (modelFetchCount <= beforeCfgFetches && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(modelFetchCount > beforeCfgFetches, "Saving plugin config must trigger automatic upstream model refresh");
    } finally {
      await relay.close();
    }
  });
});
