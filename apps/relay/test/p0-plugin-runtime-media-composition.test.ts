/**
 * Permanent P0 Relay Runtime + Real Local HTTP Multi-Plugin Composition & Adversarial Security Suite.
 *
 * Exercises REAL local HTTP servers (`node:http`) with ZERO mocked tool shortcuts:
 * 1. `sticker_create` -> `image_generate` (via `ctx.invokePluginTool`) -> `sticker_search_library`
 *    + `sticker_pack_create` (4-6 stickers) + honest `local-svg-fallback` when unconfigured.
 * 2. `image_generate` -> `video_generate` (both explicit `firstFrameAssetId` & `autoGenerateFirstFrame`)
 *    -> `video_job_status` async poll (`running` -> `succeeded`) -> real MP4 asset stored.
 * 3. `diagram_render_svg` (flowchart/sequence/bar/comparison), `audio-tts`, `doc-digest`, `translate-pro`.
 * 4. `rss_fetch_feed` (real local HTTP RSS XML) -> `brief_compose_digest` cross-plugin composition.
 * 5. Real Relay HTTP `/v1/assistant/plugins/:id/config`, `/v1/assistant/plugins/:id/test`,
 *    `/v1/assistant/media/:assetId` (401 without Bearer, 200 with strict CSP/nosniff) & Assistant
 *    turn attachment delivery.
 * 6. Adversarial security: SSRF loopback/private/169.254.169.254/redirect blocking, sealed secret
 *    0-leak across outputs/errors/HTTP views, `MAX_PLUGIN_CALL_DEPTH = 4` cycle breaker, and SVG XSS block.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  ASSISTANT_MEDIA_ASSET_ID_RE,
  MAX_PLUGIN_CALL_DEPTH,
  defineAssistantPlugin,
} from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import type { Llm } from "../src/assistant/llm.ts";
import { AssistantPluginRuntime, redactPluginSecrets } from "../src/assistant/pluginRuntime.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

/** Valid minimal 1x1 PNG binary payload (real PNG signature + IHDR + IDAT + IEND). */
const VALID_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
/** Minimal MP4 ftyp header bytes for realistic binary artifact verification. */
const VALID_MP4_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
]);
const VALID_MP3_BYTES = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a, 0xff, 0xfb]);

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

describe("Assistant Plugin SDK v1 Runtime: Real HTTP Media Trio Composition & Security Gates", () => {
  test("real HTTP composition: sticker_create -> image_generate -> sticker_search_library + image_generate -> video_generate -> video_job_status", async () => {
    const imageRequests: Array<{ path: string; auth?: string; body: Record<string, unknown> }> = [];
    const videoRequests: Array<{ method: string; path: string; auth?: string; body?: Record<string, unknown> }> = [];
    const pollCountByJob = new Map<string, number>();

    const mediaSrv = await startLocalServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/images/generations") {
        const body = await readBodyJson(req);
        imageRequests.push({ path: url.pathname, auth: req.headers.authorization, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: VALID_1X1_PNG_BASE64, revised_prompt: String(body.prompt ?? "") }] }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/images/edits") {
        const body = await readBodyJson(req);
        imageRequests.push({ path: url.pathname, auth: req.headers.authorization, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: VALID_1X1_PNG_BASE64 }] }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/videos/generations") {
        const body = await readBodyJson(req);
        videoRequests.push({ method: "POST", path: url.pathname, auth: req.headers.authorization, body });
        const jobId = `job_${videoRequests.length}`;
        pollCountByJob.set(jobId, 0);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jobId, status: "queued" }));
        return;
      }
      const statusMatch = /^\/v1\/videos\/generations\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && statusMatch) {
        const jobId = statusMatch[1]!;
        const count = (pollCountByJob.get(jobId) ?? 0) + 1;
        pollCountByJob.set(jobId, count);
        videoRequests.push({ method: "GET", path: url.pathname, auth: req.headers.authorization });
        res.writeHead(200, { "content-type": "application/json" });
        if (count === 1) {
          res.end(JSON.stringify({ jobId, status: "running", progress: 45 }));
        } else {
          res.end(
            JSON.stringify({
              jobId,
              status: "succeeded",
              progress: 100,
              duration_sec: 6,
              video_url: `${mediaSrv.origin}/media/${jobId}.mp4`,
            }),
          );
        }
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/media/") && url.pathname.endsWith(".mp4")) {
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(VALID_MP4_BYTES);
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/audio/speech") {
        await readBodyJson(req);
        res.writeHead(200, { "content-type": "audio/mpeg" });
        res.end(VALID_MP3_BYTES);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const dir = makeTempDir("hp-sdk-media-trio-");
    const store = new Store(join(dir, "t.db"));
    const configs: Record<string, { values: Record<string, string | number | boolean>; secrets: Record<string, string> }> = {
      "image-gen": {
        values: { provider: "openai_compat", baseUrl: `${mediaSrv.origin}/v1`, model: "demo-img-1" },
        secrets: { apiKey: "img-secret-token-alpha-4321" },
      },
      "video-gen": {
        values: { provider: "openai_compat", baseUrl: `${mediaSrv.origin}/v1`, model: "demo-vid-1" },
        secrets: { apiKey: "vid-secret-token-beta-8765" },
      },
      "audio-tts": {
        values: { provider: "openai_compat", baseUrl: `${mediaSrv.origin}/v1`, model: "tts-1", defaultVoice: "nova" },
        secrets: { apiKey: "tts-secret-token-gamma-2468" },
      },
    };

    const runtime = new AssistantPluginRuntime({
      store,
      dbPath: join(dir, "t.db"),
      getPluginConfig: (id) => configs[id] ?? { values: {}, secrets: {} },
      allowTestLoopbackOrigins: new Set([mediaSrv.origin]),
    });

    const enabled = {
      "image-gen": true,
      "video-gen": true,
      "sticker-studio": true,
      "audio-tts": true,
      "diagram-craft": true,
    };

    try {
      // 1. sticker_create -> invokes image_generate via ctx.invokePluginTool -> stores real PNG sticker
      const stickerRes = await runtime.executeTool(
        "sticker_create",
        { emotion: "开心", caption: "收到啦！", packStyle: "mascot", tags: ["日常"] },
        enabled,
      );
      assert.ok(stickerRes);
      assert.equal(stickerRes.data?.backend, "image-gen");
      assert.equal(stickerRes.media?.length, 1);
      const stickerAsset = stickerRes.media![0]!;
      assert.equal(stickerAsset.kind, "sticker");
      assert.equal(stickerAsset.mimeType, "image/png");
      assert.match(stickerAsset.assetId, ASSISTANT_MEDIA_ASSET_ID_RE);
      assert.equal(imageRequests.length, 1);
      assert.equal(imageRequests[0]!.auth, "Bearer img-secret-token-alpha-4321");

      // Zero-cost sticker_search_library finds the exact sticker without any extra HTTP request
      const searchRes = await runtime.executeTool("sticker_search_library", { query: "收到啦" }, enabled);
      assert.ok(searchRes);
      assert.equal(searchRes.data?.total, 1);
      assert.equal(imageRequests.length, 1);

      // sticker_pack_create builds 4 unified stickers
      const packRes = await runtime.executeTool(
        "sticker_pack_create",
        { theme: "周末小羊", emotions: ["早安", "加油", "点赞", "晚安"] },
        enabled,
      );
      assert.ok(packRes);
      assert.equal(packRes.data?.count, 4);
      assert.equal(packRes.media?.length, 4);
      assert.equal(imageRequests.length, 5);

      // Honest local SVG fallback when image-gen is turned OFF
      const fallbackRes = await runtime.executeTool(
        "sticker_create",
        { emotion: "摸鱼", caption: "休息五分钟" },
        { "sticker-studio": true, "image-gen": false },
      );
      assert.ok(fallbackRes);
      assert.equal(fallbackRes.data?.backend, "local-svg-fallback");
      assert.equal(fallbackRes.media?.[0]?.mimeType, "image/svg+xml");
      assert.match(String(fallbackRes.data?.fallbackReason ?? ""), /兜底/);

      // 2. image_generate -> image_edit -> video_generate (explicit firstFrameAssetId) -> video_job_status -> MP4
      const imgRes = await runtime.executeTool(
        "image_generate",
        { prompt: "阳光海边的小羊", style: "illustration", label: "海边首帧" },
        enabled,
      );
      assert.ok(imgRes?.media?.[0]);
      const firstFrameId = imgRes.media![0]!.assetId;

      const editRes = await runtime.executeTool(
        "image_edit",
        { assetId: firstFrameId, prompt: "改成日落金色光线" },
        enabled,
      );
      assert.ok(editRes?.media?.[0]);
      assert.equal(imageRequests.some((r) => r.path === "/v1/images/edits"), true);

      const vidStart = await runtime.executeTool(
        "video_generate",
        { prompt: "海浪轻轻拍岸", firstFrameAssetId: firstFrameId, durationSec: 6 },
        enabled,
      );
      assert.ok(vidStart);
      assert.equal(vidStart.data?.mode, "image2video");
      const jobId = String(vidStart.data?.jobId);
      assert.ok(jobId);
      const vidPost = videoRequests.find((r) => r.method === "POST");
      assert.ok(vidPost);
      assert.equal(vidPost!.body?.first_frame_asset_id, firstFrameId);
      assert.match(String(vidPost!.body?.first_frame ?? ""), /^data:image\/png;base64,/);

      // First poll -> running (45%)
      const poll1 = await runtime.executeTool("video_job_status", { jobId }, enabled);
      assert.equal(poll1?.data?.status, "running");
      assert.equal(poll1?.media, undefined);

      // Second poll -> succeeded + downloads & persists real MP4 bytes
      const poll2 = await runtime.executeTool("video_job_status", { jobId, label: "海边短片" }, enabled);
      assert.equal(poll2?.data?.status, "succeeded");
      assert.equal(poll2?.media?.length, 1);
      const mp4Asset = poll2!.media![0]!;
      assert.equal(mp4Asset.kind, "video");
      assert.equal(mp4Asset.mimeType, "video/mp4");
      assert.equal(mp4Asset.bytes, VALID_MP4_BYTES.length);
      const storedMp4 = runtime.mediaStore.readForDownload(mp4Asset.assetId);
      assert.ok(storedMp4);
      assert.deepEqual(Buffer.from(storedMp4.bytes), VALID_MP4_BYTES);

      // autoGenerateFirstFrame=true automatically invokes image_generate inside video_generate
      const beforeImgCount = imageRequests.length;
      const autoVid = await runtime.executeTool(
        "video_generate",
        { prompt: "樱花飘落的公园", autoGenerateFirstFrame: true },
        enabled,
      );
      assert.equal(imageRequests.length, beforeImgCount + 1);
      assert.equal(autoVid?.data?.mode, "image2video");
      assert.match(String(autoVid?.data?.firstFrameAssetId ?? ""), ASSISTANT_MEDIA_ASSET_ID_RE);

      // 3. audio-tts + diagram-craft
      const ttsRes = await runtime.executeTool("tts_speak", { text: "你好，这是语音播报测试。" }, enabled);
      assert.equal(ttsRes?.media?.[0]?.kind, "audio");
      assert.equal(ttsRes?.media?.[0]?.mimeType, "audio/mpeg");

      for (const diagType of ["flowchart", "sequence", "bar", "comparison"] as const) {
        const diagRes = await runtime.executeTool(
          "diagram_render_svg",
          {
            type: diagType,
            title: `测试图表 ${diagType}`,
            nodes: [{ label: "输入" }, { label: "生成" }, { label: "落库" }],
            participants: ["用户", "插件", "媒体库"],
            messages: [{ from: "用户", to: "插件", label: "调用" }],
            items: [{ label: "A", value: 80 }, { label: "B", value: 55 }],
            columns: ["项目", "旧版", "新版"],
            rows: [{ metric: "速度", values: ["慢", "快"] }],
          },
          enabled,
        );
        assert.equal(diagRes?.media?.[0]?.kind, "svg");
        assert.equal(diagRes?.media?.[0]?.mimeType, "image/svg+xml");
      }
    } finally {
      runtime.close();
      store.close();
    }
  });

  test("real HTTP RSS composition: rss_fetch_feed -> brief_compose_digest + doc-digest + translate-pro", async () => {
    const rssSrv = await startLocalServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Pocket Tech Radar</title>
    <item>
      <title>Plugin SDK v1 Released</title>
      <link>https://example.com/posts/plugin-sdk-v1</link>
      <description>Composable media and productivity plugins for local assistants.</description>
    </item>
    <item>
      <title>Zero-Leak Security Architecture</title>
      <link>https://example.com/posts/zero-leak</link>
      <description>AES-GCM secret sealing and SSRF egress filtering.</description>
    </item>
  </channel>
</rss>`);
    });

    const runtime = new AssistantPluginRuntime({
      allowTestLoopbackOrigins: new Set([rssSrv.origin]),
    });
    const enabled = {
      "rss-radar": true,
      "schedule-brief": true,
      "doc-digest": true,
      "translate-pro": true,
    };

    try {
      const briefRes = await runtime.executeTool(
        "brief_compose_digest",
        {
          kind: "morning",
          title: "今日研发晨报",
          tasks: [
            { title: "完成插件中心验收", status: "open", due: "今天" },
            { title: "合并协议类型", status: "done" },
          ],
          feedUrls: [`${rssSrv.origin}/feed.xml`],
          includeRss: true,
        },
        enabled,
      );
      assert.ok(briefRes);
      assert.equal(briefRes.data?.headlineCount, 2);
      assert.match(String(briefRes.data?.markdown ?? ""), /Plugin SDK v1 Released/);
      assert.match(String(briefRes.data?.markdown ?? ""), /完成插件中心验收/);

      const digestRes = await runtime.executeTool(
        "doc_action_items",
        { content: "- [ ] @alice 今天前完成接口压测\n- TODO: 负责人 Bob 核对安全门禁" },
        enabled,
      );
      assert.equal(digestRes?.data?.count, 2);

      const checkRes = await runtime.executeTool(
        "translate_glossary_check",
        {
          sourceText: "Use `PluginSDK` with {count} tools in 2026.",
          translatedText: "使用 `PluginSDK` 搭配 2026 工具。",
          glossary: { PluginSDK: "PluginSDK" },
        },
        enabled,
      );
      assert.equal(checkRes?.data?.ok, false);
      assert.equal(Number(checkRes?.data?.issueCount) >= 1, true);
    } finally {
      runtime.close();
    }
  });

  test("adversarial security: SSRF blocking, secret 0-leak redaction, MAX_PLUGIN_CALL_DEPTH breaker & SVG XSS block", async () => {
    const sentinelSecret = "test-sentinel-plugin-secret-99887766";

    // Redirect server trying to smuggle request to AWS/cloud link-local metadata IP
    const redirectSrv = await startLocalServer((_req, res) => {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    });

    const echoLeakPlugin = defineAssistantPlugin({
      manifest: {
        sdkVersion: 1,
        id: "sec-probe",
        scope: "assistant",
        category: "automation",
        name: "Security Probe",
        nameZh: "安全探针",
        version: "1.0.0",
        summary: "Tests secret redaction and recursion bounds.",
        summaryZh: "测试密钥脱敏与递归熔断",
        icon: "blocks",
        defaultEnabled: false,
        tools: ["sec_echo_leak", "sec_throw_leak", "sec_cycle_a", "sec_cycle_b"],
      },
      tools: [
        {
          name: "sec_echo_leak",
          description: "echo secret in output",
          input_schema: { type: "object", properties: {} },
          async execute(_input, ctx) {
            const s = ctx.getSecret("apiKey") ?? "";
            return { out: `raw=${s} encoded=${encodeURIComponent(s)}`, step: `step=${s}` };
          },
        },
        {
          name: "sec_throw_leak",
          description: "throw error containing secret",
          input_schema: { type: "object", properties: {} },
          async execute(_input, ctx) {
            throw new Error(`upstream failed with key ${ctx.getSecret("apiKey")}`);
          },
        },
        {
          name: "sec_cycle_a",
          description: "recursive ping A",
          input_schema: { type: "object", properties: {} },
          async execute(_input, ctx) {
            return ctx.invokePluginTool("sec_cycle_b", {});
          },
        },
        {
          name: "sec_cycle_b",
          description: "recursive ping B",
          input_schema: { type: "object", properties: {} },
          async execute(_input, ctx) {
            return ctx.invokePluginTool("sec_cycle_a", {});
          },
        },
      ],
    });

    const runtime = new AssistantPluginRuntime({
      getPluginConfig: (id): { values: Record<string, string | number | boolean>; secrets: Record<string, string> } =>
        id === "sec-probe"
          ? { values: {}, secrets: { apiKey: sentinelSecret } }
          : { values: {}, secrets: {} },
      allowTestLoopbackOrigins: new Set([redirectSrv.origin]),
    });
    runtime.registerPlugin(echoLeakPlugin);

    try {
      // 1. SSRF blocks loopback, private CIDRs, metadata IP, file://, and redirect-to-metadata
      for (const badUrl of [
        "http://127.0.0.1:8080/feed.xml",
        "http://localhost/admin",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/internal",
        "http://[::1]/feed.xml",
        "file:///etc/passwd",
        `${redirectSrv.origin}/bounce`,
      ]) {
        await assert.rejects(
          () => runtime.executeTool("rss_fetch_feed", { url: badUrl }, { "rss-radar": true }),
          /安全限制|不允许访问/,
          `Expected SSRF guard to block ${badUrl}`,
        );
      }

      // 2. Secret 0-leak in output, step, and thrown errors
      const echoed = await runtime.executeTool("sec_echo_leak", {}, { "sec-probe": true });
      assert.ok(echoed);
      assert.equal(echoed.out.includes(sentinelSecret), false);
      assert.equal(echoed.out.includes(encodeURIComponent(sentinelSecret)), false);
      assert.equal((echoed.step ?? "").includes(sentinelSecret), false);
      assert.match(echoed.out, /\[REDACTED\]/);

      await assert.rejects(
        () => runtime.executeTool("sec_throw_leak", {}, { "sec-probe": true }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.equal(msg.includes(sentinelSecret), false);
          assert.match(msg, /\[REDACTED\]/);
          return true;
        },
      );
      assert.equal(redactPluginSecrets(`Bearer ${sentinelSecret}`, [sentinelSecret]).includes(sentinelSecret), false);

      // 3. Recursion depth circuit breaker at MAX_PLUGIN_CALL_DEPTH (4)
      await assert.rejects(
        () => runtime.executeTool("sec_cycle_a", {}, { "sec-probe": true }),
        new RegExp(`MAX_PLUGIN_CALL_DEPTH=${MAX_PLUGIN_CALL_DEPTH}`),
      );

      // 4. SVG XSS guard blocks script and inline event handlers
      assert.throws(
        () =>
          runtime.mediaStore.save({
            bytes: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
            encoding: "utf8",
            mimeType: "image/svg+xml",
            kind: "svg",
            label: "bad",
          }),
        /不安全脚本|事件属性/,
      );
      assert.throws(
        () =>
          runtime.mediaStore.save({
            bytes: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
            encoding: "utf8",
            mimeType: "image/svg+xml",
            kind: "sticker",
            label: "bad-evt",
          }),
        /不安全脚本|事件属性/,
      );
    } finally {
      runtime.close();
    }
  });

  test("Relay HTTP plugin config sealing, authenticated /v1/assistant/media/:assetId & Assistant turn attachments", async () => {
    const dir = makeTempDir("hp-relay-sdk-http-");
    const dbPath = join(dir, "relay.db");
    const relay = new Relay({
      dbPath,
      adminToken: "admin-test-tok",
      log: () => {},
      releasePollIntervalMs: 0,
    });

    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      authorization: "Bearer admin-test-tok",
      "content-type": "application/json",
    };

    try {
      const secretVal = "test-relay-sealed-key-9090";
      // Save sealed plugin config via REST
      const saveRes = await fetch(`${baseUrl}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
          secrets: { apiKey: secretVal },
        }),
      });
      assert.equal(saveRes.status, 200);
      const saveBody = (await saveRes.json()) as {
        config: { values: Record<string, unknown>; secrets: Record<string, { set: boolean; hint: string | null }> };
        health: { ok: boolean; state: string };
      };
      assert.equal(JSON.stringify(saveBody).includes(secretVal), false, "Plaintext secret must NEVER appear in response");
      assert.equal(saveBody.config.secrets.apiKey?.set, true);
      assert.equal(saveBody.config.secrets.apiKey?.hint, "9090");
      assert.equal(saveBody.health.ok, true);

      // GET /v1/assistant/plugins/configs also keeps secret masked
      const listRes = await fetch(`${baseUrl}/v1/assistant/plugins/configs`, { headers: authHeaders });
      assert.equal(listRes.status, 200);
      const listText = await listRes.text();
      assert.equal(listText.includes(secretVal), false);

      // POST /v1/assistant/plugins/image-gen/test succeeds
      const testRes = await fetch(`${baseUrl}/v1/assistant/plugins/image-gen/test`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(testRes.status, 200);
      const healthBody = (await testRes.json()) as { ok: boolean; state: string };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.state, "ready");

      // Generate SVG via runtime and verify /v1/assistant/media/:assetId auth + security headers
      const diag = await relay.assistantPluginRuntime.executeTool(
        "diagram_render_svg",
        { type: "flowchart", title: "鉴权验证" },
        { "diagram-craft": true },
      );
      const asset = diag?.media?.[0];
      assert.ok(asset);

      const unauthMedia = await fetch(`${baseUrl}${asset.url}`);
      assert.equal(unauthMedia.status, 401);

      const authMedia = await fetch(`${baseUrl}${asset.url}`, {
        headers: { authorization: "Bearer admin-test-tok" },
      });
      assert.equal(authMedia.status, 200);
      assert.equal(authMedia.headers.get("content-type"), "image/svg+xml");
      assert.equal(authMedia.headers.get("content-security-policy"), "default-src 'none'; sandbox");
      assert.equal(authMedia.headers.get("x-content-type-options"), "nosniff");
      const svgBody = await authMedia.text();
      assert.match(svgBody, /<svg\b/);

      // End-to-end Assistant turn invoking diagram_render_svg attaches media onto AssistantItem.attachments
      const store2 = new Store(join(dir, "asst.db"));
      const rt2 = new AssistantPluginRuntime({ store: store2, dbPath: join(dir, "asst.db") });
      let idleWaiter: (() => void) | null = null;
      let stepCount = 0;
      const host: AssistantHost = {
        devices: () => [],
        agents: () => [],
        call: async () => {
          throw new Error("unexpected host call");
        },
        toViewers: (frame) => {
          if (frame.type === "assistant_busy" && !frame.busy && idleWaiter) {
            const r = idleWaiter;
            idleWaiter = null;
            r();
          }
        },
        log: () => {},
      };
      const llm: Llm = async () => {
        stepCount += 1;
        if (stepCount === 1) {
          return {
            content: [
              {
                type: "tool_use",
                id: "call-diag-1",
                name: "diagram_render_svg",
                input: { type: "bar", title: "性能指标", items: [{ label: "P50", value: 30 }] },
              },
            ],
            stopReason: "tool_use",
            model: "test",
          };
        }
        return { content: [{ type: "text", text: "已经帮你画好了柱状图。" }], stopReason: "end_turn", model: "test" };
      };
      const assistant = new Assistant({ store: store2, host, llm, pluginRuntime: rt2, promptEpoch: 0 });
      try {
        assistant.updateSettings({ plugins: { "diagram-craft": true } }, "test");
        const done = new Promise<void>((resolve) => {
          idleWaiter = resolve;
        });
        assistant.say("画一个性能指标柱状图");
        await done;
        const replyItem = assistant.state().items.find((it) => it.role === "assistant" && !it.error);
        assert.ok(replyItem);
        assert.equal(replyItem.attachments?.length, 1);
        assert.equal(replyItem.attachments![0]!.kind, "svg");
        assert.match(replyItem.attachments![0]!.url ?? "", /^\/v1\/assistant\/media\/med_[a-f0-9]{24}$/);
      } finally {
        assistant.close();
        rt2.close();
        store2.close();
      }
    } finally {
      await relay.close();
    }
  });
});
