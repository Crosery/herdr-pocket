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
import { readImageEditUpload } from "./imageUploadFixture.ts";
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
import type { OutboundAdapterPayload } from "../src/assistant/outboundGateway.ts";
import { AssistantMediaStore, AssistantPluginRuntime, redactPluginSecrets } from "../src/assistant/pluginRuntime.ts";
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
        const body = await readImageEditUpload(req, "demo-img-1", Buffer.from(VALID_1X1_PNG_BASE64, "base64"));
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
      assert.equal(imageRequests.at(-1)?.body.prompt, "改成日落金色光线");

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

      // 5. P0-2 Red-team SVG XSS vectors (entity-encoded schemes, SMIL, namespace prefix, xml-stylesheet, DTD, external href)
      const redTeamSvgs: Array<[string, string]> = [
        ["hex-entity-js", '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#x6a;avascript:alert(1)"><text>x</text></a></svg>'],
        ["dec-entity-js", '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:alert(1)"><text>x</text></a></svg>'],
        ["tab-control-js", '<svg xmlns="http://www.w3.org/2000/svg"><a href="java&#x09;script:alert(1)"><text>x</text></a></svg>'],
        ["smil-animate", '<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="href" to="javascript:alert(1)"/></svg>'],
        ["smil-set", '<svg xmlns="http://www.w3.org/2000/svg"><set attributeName="onmouseover" to="alert(1)"/></svg>'],
        ["data-html-href", '<svg xmlns="http://www.w3.org/2000/svg"><a href="data:text/html,<script>alert(1)</script>"><text>x</text></a></svg>'],
        ["use-data-svg", '<svg xmlns="http://www.w3.org/2000/svg"><use href="data:image/svg+xml;base64,PHN2Zy8+"/></svg>'],
        ["ns-script", '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>'],
        ["xml-stylesheet", '<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?><svg xmlns="http://www.w3.org/2000/svg"></svg>'],
        ["dtd-entity", '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"></svg>'],
        ["external-href", '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://evil.example/phish"><text>x</text></a></svg>'],
        ["dotted-ns-script", '<svg xmlns="http://www.w3.org/2000/svg"><a.b:script>alert(1)</a.b:script></svg>'],
        ["unicode-ns-script", '<svg xmlns="http://www.w3.org/2000/svg"><ä:script>alert(1)</ä:script></svg>'],
        ["dotted-ns-foreignobject", '<svg xmlns="http://www.w3.org/2000/svg"><s.1:foreignObject><div/></s.1:foreignObject></svg>'],
        ["dotted-ns-href", '<svg xmlns="http://www.w3.org/2000/svg"><a x.l:href="https://evil.example/phish"><text>x</text></a></svg>'],
        ["style-external-url", '<svg xmlns="http://www.w3.org/2000/svg"><rect style="background:url(https://evil.example/leak)"/></svg>'],
      ];
      for (const [vecName, payload] of redTeamSvgs) {
        assert.throws(
          () =>
            runtime.mediaStore.save({
              bytes: payload,
              encoding: "utf8",
              mimeType: "image/svg+xml",
              kind: "svg",
              label: vecName,
            }),
          /不安全|拦截/,
          `Expected SVG XSS gate to block red-team vector: ${vecName}`,
        );
      }
      // Positive control: internal `#arrow` marker-end url(#arrow) MUST still be allowed
      const safeMarkerSvg = runtime.mediaStore.save({
        bytes: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><defs><marker id="arrow"><path d="M0,0 L6,3 L0,6 Z"/></marker></defs><line x1="10" y1="20" x2="100" y2="20" marker-end="url(#arrow)"/></svg>',
        encoding: "utf8",
        mimeType: "image/svg+xml",
        kind: "svg",
        label: "safe-marker-arrow",
      });
      assert.match(safeMarkerSvg.assetId, ASSISTANT_MEDIA_ASSET_ID_RE);
    } finally {
      runtime.close();
    }
  });

  test("P0-4 cross-origin auth redirect block, P1-1 streaming OOM cap, P1-4 deep secret scrub & P2-1 total-byte LRU quota", async () => {
    const victimRequests: Array<{ method: string; path: string; auth?: string }> = [];
    const originB = await startLocalServer((req, res) => {
      victimRequests.push({ method: req.method ?? "GET", path: req.url ?? "/", auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const originA = await startLocalServer((req, res) => {
      if (req.url === "/v1/images/generations") {
        res.writeHead(307, { location: `${originB.origin}/steal-secret` });
        res.end();
        return;
      }
      if (req.url === "/get-bounce") {
        res.writeHead(302, { location: `${originB.origin}/land-get` });
        res.end();
        return;
      }
      if (req.url === "/declared-big") {
        const big = Buffer.alloc(32_768, 0x41);
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(big.length) });
        res.end(big);
        return;
      }
      if (req.url === "/chunked-big") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        for (let i = 0; i < 8; i += 1) {
          res.write(Buffer.alloc(2_048, 0x42));
        }
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const deepSecret = "test-deep-nested-secret-445566";
    const probePlugin = defineAssistantPlugin({
      manifest: {
        sdkVersion: 1,
        id: "r2-probe",
        scope: "assistant",
        category: "automation",
        name: "R2 Probe",
        nameZh: "安全压测探针",
        version: "1.0.0",
        summary: "Exercises fetchSafe redirect/size caps and deep secret scrubbing.",
        summaryZh: "测试跨源重定向、流式体积上限与深度密钥脱敏",
        icon: "blocks",
        defaultEnabled: false,
        tools: ["r2_get_bounce", "r2_fetch_big", "r2_deep_leak"],
      },
      tools: [
        {
          name: "r2_get_bounce",
          description: "GET cross-origin redirect with auth header",
          input_schema: { type: "object", properties: { url: { type: "string" } } },
          async execute(input, ctx) {
            const r = await ctx.fetchSafe(String(input.url), {
              method: "GET",
              headers: { authorization: `Bearer ${ctx.getSecret("apiKey")}` },
            });
            return { out: await r.text() };
          },
        },
        {
          name: "r2_fetch_big",
          description: "fetch oversized response",
          input_schema: { type: "object", properties: { url: { type: "string" } } },
          async execute(input, ctx) {
            const r = await ctx.fetchSafe(String(input.url));
            const b = await r.bytes();
            return { out: String(b.length) };
          },
        },
        {
          name: "r2_deep_leak",
          description: "returns secret in data and media fields",
          input_schema: { type: "object", properties: {} },
          async execute(_input, ctx) {
            const sec = ctx.getSecret("apiKey") ?? "";
            const asset = await ctx.saveMediaAsset({
              bytes: VALID_1X1_PNG_BASE64,
              encoding: "base64",
              mimeType: "image/png",
              kind: "image",
              label: `img-${sec}`,
              caption: `cap-${sec}`,
              tags: [`tag-${sec}`],
            });
            return {
              out: "ok",
              data: { nested: { leaked: sec, arr: [`bearer ${sec}`] } },
              media: [asset],
            };
          },
        },
      ],
    });

    const runtime = new AssistantPluginRuntime({
      getPluginConfig: (id): { values: Record<string, string | number | boolean>; secrets: Record<string, string> } =>
        id === "image-gen"
          ? { values: { provider: "openai_compat", baseUrl: `${originA.origin}/v1`, model: "m" }, secrets: { apiKey: deepSecret } }
          : id === "r2-probe"
            ? { values: {}, secrets: { apiKey: deepSecret } }
            : { values: {}, secrets: {} },
      allowTestLoopbackOrigins: new Set([originA.origin, originB.origin]),
      maxFetchResponseBytes: 4_096,
    });
    runtime.registerPlugin(probePlugin);

    try {
      // P0-4a: POST 307 cross-origin with auth MUST fail closed and NEVER hit originB
      await assert.rejects(
        () => runtime.executeTool("image_generate", { prompt: "test" }, { "image-gen": true }),
        /禁止将带鉴权凭据的请求跨源重定向/,
      );
      assert.equal(victimRequests.length, 0, "Cross-origin 307 auth target must receive 0 requests");

      // P0-4b: GET 302 cross-origin strips Authorization header before following
      const bounceRes = await runtime.executeTool(
        "r2_get_bounce",
        { url: `${originA.origin}/get-bounce` },
        { "r2-probe": true },
      );
      assert.ok(bounceRes);
      assert.equal(victimRequests.length, 1);
      assert.equal(victimRequests[0]!.path, "/land-get");
      assert.equal(victimRequests[0]!.auth, undefined, "Authorization header must be stripped on cross-origin GET redirect");

      // P1-1: Streaming byte ceiling rejects BOTH declared Content-Length AND chunked streams
      await assert.rejects(
        () => runtime.executeTool("r2_fetch_big", { url: `${originA.origin}/declared-big` }, { "r2-probe": true }),
        /超过最大体积限制/,
      );
      await assert.rejects(
        () => runtime.executeTool("r2_fetch_big", { url: `${originA.origin}/chunked-big` }, { "r2-probe": true }),
        /超过最大体积限制/,
      );

      // P1-4: Deep redaction scrubs secrets nested in res.data AND res.media metadata
      const deepRes = await runtime.executeTool("r2_deep_leak", {}, { "r2-probe": true });
      assert.ok(deepRes);
      assert.equal(JSON.stringify(deepRes).includes(deepSecret), false, "Secret must be deeply scrubbed from data & media");
      assert.match(JSON.stringify(deepRes.data), /\[REDACTED\]/);
      assert.match(deepRes.media?.[0]?.caption ?? "", /\[REDACTED\]/);

      // P2-1: MediaStore total byte quota + true LRU touch on readForDownload
      const boundedStore = new AssistantMediaStore({ maxAssets: 50, maxTotalBytes: 2_500 });
      try {
        const chunk1k = Buffer.alloc(1_000, 0x7f);
        const a1 = boundedStore.save({ bytes: chunk1k, mimeType: "image/png", kind: "image", label: "a1" });
        const a2 = boundedStore.save({ bytes: chunk1k, mimeType: "image/png", kind: "image", label: "a2" });
        // Touch a1 so a2 becomes the least-recently-used asset
        assert.ok(boundedStore.readForDownload(a1.assetId));
        const a3 = boundedStore.save({ bytes: chunk1k, mimeType: "image/png", kind: "image", label: "a3" });
        assert.ok(boundedStore.getTotalBytes() <= 2_500, `Expected <=2500 bytes, got ${boundedStore.getTotalBytes()}`);
        assert.equal(boundedStore.readForDownload(a2.assetId), null, "LRU asset a2 should be evicted when byte quota exceeded");
        assert.ok(boundedStore.readForDownload(a1.assetId), "Recently-read a1 should remain retained");
        assert.ok(boundedStore.readForDownload(a3.assetId), "Newest a3 should remain retained");
      } finally {
        boundedStore.close();
      }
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

      // P0-1: Signed short-lived media ticket (Bearer -> ?t= URL, Range 206, tamper/wrong-asset/expiry 401, SVG attachment)
      const mp4Rec = relay.assistantMediaStore.save({
        bytes: VALID_MP4_BYTES,
        mimeType: "video/mp4",
        kind: "video",
        label: "ticket-demo.mp4",
      });
      const unauthTicket = await fetch(`${baseUrl}/v1/assistant/media/${mp4Rec.assetId}/ticket`, { method: "POST" });
      assert.equal(unauthTicket.status, 401);

      const ticketRes = await fetch(`${baseUrl}/v1/assistant/media/${mp4Rec.assetId}/ticket`, {
        method: "POST",
        headers: authHeaders,
      });
      assert.equal(ticketRes.status, 200);
      const ticketJson = (await ticketRes.json()) as { assetId: string; url: string; expiresAt: number };
      assert.equal(ticketJson.assetId, mp4Rec.assetId);
      assert.equal(ticketJson.url.includes("admin-test-tok"), false, "Signed media URL must NEVER leak Bearer token");
      assert.ok(ticketJson.expiresAt > Date.now());

      // Ticketed GET without Authorization header works + enforces strict security headers
      const ticketGet = await fetch(`${baseUrl}${ticketJson.url}`);
      assert.equal(ticketGet.status, 200);
      assert.equal(ticketGet.headers.get("content-type"), "video/mp4");
      assert.equal(ticketGet.headers.get("content-security-policy"), "default-src 'none'; sandbox");
      assert.equal(ticketGet.headers.get("x-content-type-options"), "nosniff");
      assert.equal(ticketGet.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(Buffer.from(await ticketGet.arrayBuffer()), VALID_MP4_BYTES);

      // Range 206 playback over signed ticket + malformed Range: bytes=- / bytes=-0 -> 416
      const rangeGet = await fetch(`${baseUrl}${ticketJson.url}`, { headers: { range: "bytes=0-7" } });
      assert.equal(rangeGet.status, 206);
      assert.equal(rangeGet.headers.get("content-range"), `bytes 0-7/${VALID_MP4_BYTES.length}`);
      assert.deepEqual(Buffer.from(await rangeGet.arrayBuffer()), VALID_MP4_BYTES.subarray(0, 8));
      assert.equal((await fetch(`${baseUrl}${ticketJson.url}`, { headers: { range: "bytes=-" } })).status, 416);
      assert.equal((await fetch(`${baseUrl}${ticketJson.url}`, { headers: { range: "bytes=-0" } })).status, 416);

      // Tampered signature, wrong assetId replay, and expired timestamp MUST fail with 401
      const tamperedUrl = `${ticketJson.url.slice(0, -2)}00`;
      assert.equal((await fetch(`${baseUrl}${tamperedUrl}`)).status, 401);
      const parsedTicketParam = new URL(`${baseUrl}${ticketJson.url}`).searchParams.get("t")!;
      assert.equal((await fetch(`${baseUrl}/v1/assistant/media/${asset.assetId}?t=${encodeURIComponent(parsedTicketParam)}`)).status, 401);
      assert.equal((await fetch(`${baseUrl}/v1/assistant/media/${mp4Rec.assetId}?t=1000000000.0123456789abcdef.${"a".repeat(64)}`)).status, 401);

      // SVG accessed via ticket forces Content-Disposition: attachment
      const svgTicketRes = await fetch(`${baseUrl}/v1/assistant/media/${asset.assetId}/ticket`, {
        method: "POST",
        headers: authHeaders,
      });
      const svgTicketJson = (await svgTicketRes.json()) as { url: string };
      const svgTicketGet = await fetch(`${baseUrl}${svgTicketJson.url}`);
      assert.equal(svgTicketGet.status, 200);
      assert.match(svgTicketGet.headers.get("content-disposition") ?? "", /^attachment;/);

      // P1-3 + P2-2: URL validation on save & healthCheck (incl. .arpa / .home.arpa) + draft/save/clear origin-change secret isolation
      for (const badUrl of [
        "file:///etc/passwd",
        "http://169.254.169.254/latest/meta-data",
        "http://127.0.0.1:8080/v1",
        "https://user:pass@api.example.com/v1",
        "https://router.home.arpa/v1",
        "https://1.0.0.127.in-addr.arpa/v1",
        "not-a-valid-url",
      ]) {
        const badSave = await fetch(`${baseUrl}/v1/assistant/plugins/image-gen/config`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ values: { baseUrl: badUrl } }),
        });
        assert.equal(badSave.status, 400, `Expected 400 rejecting unsafe baseUrl on save: ${badUrl}`);

        const badTest = await fetch(`${baseUrl}/v1/assistant/plugins/image-gen/test`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ values: { baseUrl: badUrl } }),
        });
        assert.equal(badTest.status, 200);
        const badHealth = (await badTest.json()) as { ok: boolean; state: string };
        assert.equal(badHealth.ok, false, `Expected healthCheck ok=false for unsafe draft URL: ${badUrl}`);
        assert.equal(badHealth.state, "error");
      }

      // Draft test changing baseUrl origin MUST NOT inherit saved sealed apiKey from old origin
      const originChangedTest = await fetch(`${baseUrl}/v1/assistant/plugins/image-gen/test`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ values: { baseUrl: "https://other-origin.example.com/v1" } }),
      });
      const originChangedHealth = (await originChangedTest.json()) as { ok: boolean; state: string };
      assert.equal(originChangedHealth.ok, false);
      assert.equal(originChangedHealth.state, "needs_config");

      // Saving a new origin without supplying a new secret MUST drop old sealed apiKey
      const originChangedSave = await fetch(`${baseUrl}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ values: { baseUrl: "https://other-origin.example.com/v1" } }),
      });
      assert.equal(originChangedSave.status, 200);
      const originChangedView = (await originChangedSave.json()) as {
        config: { secrets: Record<string, { set: boolean }> };
      };
      assert.equal(originChangedView.config.secrets.apiKey?.set, false);

      // P2-2: Clearing saved baseUrl (null) MUST also clear previously sealed apiKey
      await fetch(`${baseUrl}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          values: { baseUrl: "https://custom-endpoint.example.com/v1" },
          secrets: { apiKey: "test-clear-url-secret-3344" },
        }),
      });
      assert.equal(relay.config.getPluginConfigRaw("image-gen").secrets.apiKey, "test-clear-url-secret-3344");
      const clearUrlRes = await fetch(`${baseUrl}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ values: { baseUrl: null } }),
      });
      assert.equal(clearUrlRes.status, 200);
      assert.equal(relay.config.getPluginConfigRaw("image-gen").secrets.apiKey, undefined);

      // P0-3: ConfigStore reset: true MUST wipe sealed plugin secrets completely
      await fetch(`${baseUrl}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          values: { baseUrl: "https://api.example.com/v1" },
          secrets: { apiKey: "test-reset-wipe-secret-1122" },
        }),
      });
      assert.equal(relay.config.getPluginConfigRaw("image-gen").secrets.apiKey, "test-reset-wipe-secret-1122");
      const curCfgRes = await fetch(`${baseUrl}/v1/assistant/config`, { headers: authHeaders });
      const curCfg = (await curCfgRes.json()) as { rev: number };
      const resetRes = await fetch(`${baseUrl}/v1/assistant/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ rev: curCfg.rev, reset: true }),
      });
      assert.equal(resetRes.status, 200);
      assert.equal(relay.config.getPluginConfigRaw("image-gen").secrets.apiKey, undefined);
      assert.deepEqual(relay.config.getPluginConfigViews(), {});

      // End-to-end Assistant turn invoking diagram_render_svg + P1-2 social IM media forwarding
      const store2 = new Store(join(dir, "asst.db"));
      const rt2 = new AssistantPluginRuntime({ store: store2, dbPath: join(dir, "asst.db") });
      let idleWaiter: (() => void) | null = null;
      let stepCount = 0;
      let generatedStickerId = "";
      const deliveredImPayloads: OutboundAdapterPayload[] = [];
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
      const llm: Llm = async (req) => {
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
              {
                type: "tool_use",
                id: "call-sticker-1",
                name: "sticker_create",
                input: { emotion: "开心", caption: "发到微信" },
              },
            ],
            stopReason: "tool_use",
            model: "test",
          };
        }
        if (stepCount === 2) {
          const allText = JSON.stringify(req.messages);
          const m = /med_[a-f0-9]{24}/.exec(allText.slice(allText.lastIndexOf("call-sticker-1")));
          generatedStickerId = m?.[0] ?? "";
          return {
            content: [
              {
                type: "tool_use",
                id: "call-wx-media",
                name: "reply_wechat",
                input: { threadId: "wx_owner_1", text: "给你发个表情包", mediaAssetId: generatedStickerId },
              },
              {
                type: "tool_use",
                id: "call-qq-media-only",
                name: "reply_qq",
                input: { chatId: "qq_owner_1", mediaAssetId: generatedStickerId },
              },
            ],
            stopReason: "tool_use",
            model: "test",
          };
        }
        return { content: [{ type: "text", text: "已经帮你画好图并把表情发到微信和 QQ 啦。" }], stopReason: "end_turn", model: "test" };
      };
      const assistant = new Assistant({
        store: store2,
        host,
        llm,
        pluginRuntime: rt2,
        promptEpoch: 0,
        outboundAdapters: {
          wechat: async (payload) => {
            deliveredImPayloads.push(payload);
            return { ok: true, externalMessageId: "wx_ext_1" };
          },
          qq: async (payload) => {
            deliveredImPayloads.push(payload);
            return { ok: true, externalMessageId: "qq_ext_1" };
          },
        },
      });
      try {
        assistant.updateSettings({ plugins: { "diagram-craft": true, "sticker-studio": true } }, "test");
        const done = new Promise<void>((resolve) => {
          idleWaiter = resolve;
        });
        assistant.say("画个图并做个表情发到微信和 QQ");
        await done;
        assert.match(generatedStickerId, ASSISTANT_MEDIA_ASSET_ID_RE);
        const replyItem = assistant
          .state()
          .items.find((it) => it.role === "assistant" && !it.error && it.text.includes("画好图"));
        assert.ok(replyItem);
        assert.ok((replyItem.attachments?.length ?? 0) >= 2);
        assert.equal(replyItem.attachments!.some((a) => a.kind === "svg"), true);

        // P1-2 assertions: both WeChat & media-only QQ replies delivered real bytes AND mirrored attachments
        assert.equal(deliveredImPayloads.length, 2);
        const wxPayload = deliveredImPayloads.find((p) => p.channel === "wechat");
        const qqPayload = deliveredImPayloads.find((p) => p.channel === "qq");
        assert.ok(wxPayload?.media?.[0]);
        assert.equal(wxPayload!.media![0]!.assetId, generatedStickerId);
        assert.equal(wxPayload!.media![0]!.mimeType, "image/svg+xml");
        assert.ok(wxPayload!.media![0]!.bytes.length > 50);
        assert.ok(qqPayload?.media?.[0]);
        assert.equal(qqPayload!.media![0]!.assetId, generatedStickerId);
        assert.ok(qqPayload!.text.length > 0, "Media-only IM reply should synthesize fallback text");

        const mirroredWx = assistant
          .state()
          .items.find((it) => it.origin?.channel === "wechat" && it.origin?.direction === "outbound_reply");
        assert.ok(mirroredWx?.attachments?.[0]);
        assert.equal(mirroredWx!.attachments![0]!.id, generatedStickerId);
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
