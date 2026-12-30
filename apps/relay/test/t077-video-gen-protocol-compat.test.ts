/**
 * Pure-offline loopback contract tests for `video-gen` multi-protocol compatibility,
 * nested response parsing, binary container verification, error handling, and first-frame linkage.
 *
 * Security & hermeticity guarantees:
 * - Zero outbound network requests (127.0.0.1 ephemeral port stubs only).
 * - Zero real credentials, zero external service names, zero paid API calls.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { ASSISTANT_MEDIA_ASSET_ID_RE } from "@herdr-pocket/protocol";
import { AssistantPluginRuntime, type PluginRuntimeConfigSlice } from "../src/assistant/pluginRuntime.ts";
import { Store } from "../src/store.ts";

const EMPTY_CONFIG: PluginRuntimeConfigSlice = { values: {}, secrets: {} };

const VALID_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const VALID_MP4_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
]);
const VALID_WEBM_BYTES = Buffer.from([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81,
  0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81,
]);

const openServers: Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function startStubServer(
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
  for (const srv of openServers) await new Promise<void>((resolve) => srv.close(() => resolve()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("T-077 video-gen multi-protocol offline contract suite", () => {
  test("OpenAI /v1/videos fallback with multipart input_reference, in_progress polling, and /videos/:id/content binary download", async () => {
    const requests: Array<{ method: string; path: string; contentType: string; auth?: string; bodyLen: number }> = [];
    let pollStep = 0;

    const srv = await startStubServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const raw = await readRawBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: url.pathname,
        contentType: String(req.headers["content-type"] ?? ""),
        auth: req.headers.authorization,
        bodyLen: raw.byteLength,
      });

      if (req.method === "POST" && url.pathname === "/v1/images/generations") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: VALID_1X1_PNG_BASE64 }] }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/videos/generations") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "route not found" } }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        const text = raw.toString("latin1");
        assert.match(String(req.headers["content-type"] ?? ""), /^multipart\/form-data; boundary=/);
        assert.ok(text.includes('name="input_reference"'), "expected multipart input_reference file field");
        assert.ok(text.includes('name="seconds"'), "expected multipart seconds field");
        assert.ok(text.includes('name="size"'), "expected multipart size field");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "vid_oai_001", object: "video", status: "queued", seconds: "8" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_oai_001") {
        pollStep += 1;
        res.writeHead(200, { "content-type": "application/json" });
        if (pollStep === 1) {
          res.end(JSON.stringify({ id: "vid_oai_001", object: "video", status: "in_progress", progress: 60 }));
        } else {
          res.end(JSON.stringify({ id: "vid_oai_001", object: "video", status: "completed", progress: 100, seconds: "8" }));
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_oai_001/content") {
        assert.equal(req.headers.authorization, "Bearer stub-video-secret-9988");
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(VALID_MP4_BYTES);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const dir = makeTempDir("hp-vid-oai-");
    const store = new Store(join(dir, "t.db"));
    const runtime = new AssistantPluginRuntime({
      store,
      dbPath: join(dir, "t.db"),
      allowTestLoopbackOrigins: new Set([srv.origin]),
      getPluginConfig: (id): PluginRuntimeConfigSlice =>
        id === "image-gen"
          ? { values: { provider: "openai_compat", baseUrl: srv.origin, model: "stub-img" }, secrets: { apiKey: "stub-img-secret-1122" } }
          : id === "video-gen"
            ? { values: { provider: "openai_compat", baseUrl: srv.origin, model: "sora-2" }, secrets: { apiKey: "stub-video-secret-9988" } }
            : EMPTY_CONFIG,
    });

    try {
      // Bare origin auto-normalizes to /v1 and autoGenerateFirstFrame invokes image_generate cleanly
      const startRes = await runtime.executeTool(
        "video_generate",
        { prompt: "海风吹过纸飞机", autoGenerateFirstFrame: true, durationSec: 8, aspectRatio: "16:9" },
        { "image-gen": true, "video-gen": true },
      );
      assert.ok(startRes);
      assert.equal(startRes.data?.jobId, "vid_oai_001");
      assert.equal(startRes.data?.apiFlavor, "openai_videos");
      assert.equal(startRes.data?.mode, "image2video");
      assert.match(String(startRes.data?.firstFrameAssetId ?? ""), ASSISTANT_MEDIA_ASSET_ID_RE);

      // Passing apiFlavor directly polls /v1/videos/:id without an unnecessary 404 probe
      const poll1 = await runtime.executeTool(
        "video_job_status",
        { jobId: "vid_oai_001", apiFlavor: "openai_videos" },
        { "video-gen": true },
      );
      assert.equal(poll1?.data?.status, "running");
      assert.equal(poll1?.data?.progress, 60);
      assert.equal(requests.filter((r) => r.method === "GET" && r.path.includes("/videos/generations/")).length, 0);

      const poll2 = await runtime.executeTool(
        "video_job_status",
        { jobId: "vid_oai_001", apiFlavor: "openai_videos", label: "纸飞机短片" },
        { "video-gen": true },
      );
      assert.equal(poll2?.data?.status, "succeeded");
      assert.equal(poll2?.media?.length, 1);
      const saved = poll2!.media![0]!;
      assert.equal(saved.kind, "video");
      assert.equal(saved.mimeType, "video/mp4");
      assert.equal(saved.durationSec, 8);
      assert.deepEqual(Buffer.from(runtime.mediaStore.readForDownload(saved.assetId)!.bytes), VALID_MP4_BYTES);
    } finally {
      runtime.close();
      store.close();
    }
  });

  test("async_http /tasks fallback, nested task_id/task_result WebM extraction, and FAILURE/CANCELLED termination", async () => {
    const polls = new Map<string, number>();

    const srv = await startStubServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const raw = await readRawBody(req);
      if (req.method === "POST" && url.pathname === "/api/jobs") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/tasks") {
        const body = JSON.parse(raw.toString("utf8")) as { prompt?: string };
        const taskId = body.prompt?.includes("fail-case") ? "tsk_fail_1" : "tsk_ok_1";
        polls.set(taskId, 0);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { task_id: taskId, task_status: "SUBMITTED" } }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/jobs/tsk_ok_1") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/tasks/tsk_ok_1") {
        const n = (polls.get("tsk_ok_1") ?? 0) + 1;
        polls.set("tsk_ok_1", n);
        res.writeHead(200, { "content-type": "application/json" });
        if (n === 1) {
          res.end(JSON.stringify({ data: { task_id: "tsk_ok_1", task_status: "IN_PROGRESS", progress: "75%" } }));
        } else {
          res.end(
            JSON.stringify({
              data: {
                task_id: "tsk_ok_1",
                task_status: "SUCCESS",
                task_result: { videos: [{ url: `${srv.origin}/cdn/clip.webm` }] },
              },
            }),
          );
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/tasks/tsk_fail_1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { task_id: "tsk_fail_1", task_status: "FAILURE", fail_reason: "safety filter blocked" } }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/cdn/clip.webm") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(VALID_WEBM_BYTES);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const dir = makeTempDir("hp-vid-async-");
    const store = new Store(join(dir, "t.db"));
    const runtime = new AssistantPluginRuntime({
      store,
      dbPath: join(dir, "t.db"),
      allowTestLoopbackOrigins: new Set([srv.origin]),
      getPluginConfig: (id): PluginRuntimeConfigSlice =>
        id === "video-gen"
          ? { values: { provider: "async_http", baseUrl: `${srv.origin}/api`, model: "kling-v2" }, secrets: { apiKey: "stub-async-key-5544" } }
          : EMPTY_CONFIG,
    });

    try {
      const startOk = await runtime.executeTool("video_generate", { prompt: "云层缓缓飘过山谷" }, { "video-gen": true });
      assert.equal(startOk?.data?.jobId, "tsk_ok_1");
      assert.equal(startOk?.data?.status, "queued");
      assert.equal(startOk?.data?.apiFlavor, "async_tasks");

      // Omit apiFlavor to verify GET /jobs -> 404 -> GET /tasks fallback
      const p1 = await runtime.executeTool("video_job_status", { jobId: "tsk_ok_1" }, { "video-gen": true });
      assert.equal(p1?.data?.status, "running");
      assert.equal(p1?.data?.progress, 75);

      const p2 = await runtime.executeTool("video_job_status", { jobId: "tsk_ok_1", apiFlavor: "async_tasks" }, { "video-gen": true });
      assert.equal(p2?.data?.status, "succeeded");
      assert.equal(p2?.media?.[0]?.mimeType, "video/webm");
      assert.deepEqual(Buffer.from(runtime.mediaStore.readForDownload(p2!.media![0]!.assetId)!.bytes), VALID_WEBM_BYTES);

      // FAILURE status terminates cleanly with extracted fail_reason (never misclassified as running)
      const startFail = await runtime.executeTool("video_generate", { prompt: "fail-case test" }, { "video-gen": true });
      assert.equal(startFail?.data?.jobId, "tsk_fail_1");
      const pf = await runtime.executeTool("video_job_status", { jobId: "tsk_fail_1", apiFlavor: "async_tasks" }, { "video-gen": true });
      assert.equal(pf?.data?.status, "failed");
      assert.equal(pf?.data?.error, "safety filter blocked");
      assert.equal(JSON.parse(pf!.out).ok, false);
    } finally {
      runtime.close();
      store.close();
    }
  });

  test("synchronous completion, no double-submit on 429/500, invalid container rejection, secret-echo block, and disabled image-gen guard", async () => {
    let postCount = 0;
    let mode: "sync_ok" | "rate_limit" | "bad_html" | "missing_id" | "secret_echo" = "sync_ok";
    const secret = "stub-video-secret-do-not-leak-7788";

    const srv = await startStubServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      await readRawBody(req);
      if (req.method === "POST" && url.pathname === "/v1/videos/generations") {
        postCount += 1;
        if (mode === "rate_limit") {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "rate limit exceeded" } }));
          return;
        }
        if (mode === "missing_id") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "queued" }));
          return;
        }
        if (mode === "secret_echo") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "job_echo", status: "queued", debug: secret }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `job_${mode}`,
            url: `${srv.origin}/v1/videos/generations/job_${mode}`,
            status: "COMPLETED",
            output: { video_url: `${srv.origin}/dl/${mode}.mp4` },
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/dl/sync_ok.mp4") {
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(VALID_MP4_BYTES);
        return;
      }
      if (req.method === "GET" && url.pathname === "/dl/bad_html.mp4") {
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end("<!doctype html><html><body>gateway error</body></html>");
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const dir = makeTempDir("hp-vid-guard-");
    const store = new Store(join(dir, "t.db"));
    let configured = true;
    const runtime = new AssistantPluginRuntime({
      store,
      dbPath: join(dir, "t.db"),
      allowTestLoopbackOrigins: new Set([srv.origin]),
      getPluginConfig: (id): PluginRuntimeConfigSlice =>
        id === "video-gen" && configured
          ? { values: { provider: "openai_compat", baseUrl: `${srv.origin}/v1`, model: "veo-3" }, secrets: { apiKey: secret } }
          : EMPTY_CONFIG,
    });

    try {
      // 1. Synchronous COMPLETED with output.video_url persists MP4 immediately
      const syncRes = await runtime.executeTool("video_generate", { prompt: "日落海面" }, { "video-gen": true });
      assert.equal(syncRes?.data?.status, "succeeded");
      assert.equal(syncRes?.media?.[0]?.mimeType, "video/mp4");

      // 2. 429 must NOT trigger a fallback POST to /v1/videos (zero double-billing)
      mode = "rate_limit";
      const beforePosts = postCount;
      await assert.rejects(
        () => runtime.executeTool("video_generate", { prompt: "触发限流" }, { "video-gen": true }),
        /HTTP 429/,
      );
      assert.equal(postCount, beforePosts + 1);

      // 3. HTML masquerading as video/mp4 is rejected before saving to mediaStore
      mode = "bad_html";
      const countBeforeBad = runtime.mediaStore.list({ kind: "video" }).length;
      await assert.rejects(
        () => runtime.executeTool("video_generate", { prompt: "坏视频流" }, { "video-gen": true }),
        /MP4\/WebM/,
      );
      assert.equal(runtime.mediaStore.list({ kind: "video" }).length, countBeforeBad);

      // 4. Missing jobId throws clear error instead of fabricating fake vjob_*
      mode = "missing_id";
      await assert.rejects(
        () => runtime.executeTool("video_generate", { prompt: "无任务号" }, { "video-gen": true }),
        /任务 ID/,
      );

      // 5. Upstream echoing secret is intercepted
      mode = "secret_echo";
      await assert.rejects(
        () => runtime.executeTool("video_generate", { prompt: "回显密钥" }, { "video-gen": true }),
        /敏感信息/,
      );

      // 6. autoGenerateFirstFrame when image-gen is disabled gives crisp NEEDS_CONFIG guidance
      await assert.rejects(
        () =>
          runtime.executeTool(
            "video_generate",
            { prompt: "需要首帧", autoGenerateFirstFrame: true },
            { "video-gen": true, "image-gen": false },
          ),
        /NEEDS_CONFIG.*AI 生图/,
      );

      // 7. Unconfigured video-gen returns NEEDS_CONFIG on generate/poll while video_storyboard stays offline-ready
      configured = false;
      await assert.rejects(
        () => runtime.executeTool("video_generate", { prompt: "未配置" }, { "video-gen": true }),
        /NEEDS_CONFIG/,
      );
      const sb = await runtime.executeTool("video_storyboard", { concept: "海边清晨", shotCount: 3 }, { "video-gen": true });
      assert.equal(sb?.data?.shotCount, 3);
    } finally {
      runtime.close();
      store.close();
    }
  });
});
