/**
 * Permanent P0 regression & security suite for Personal Assistant real multimodal image uploads:
 * 1. Pure-image turns (empty text), mixed text+image turns, and 4-image batches persist
 *    lightweight metadata in SQLite (zero multi-MB base64 in SQLite/WS) and write random-named
 *    verified raster files to Relay's controlled attachment directory.
 * 2. Real `{ type: "image", mimeType, data }` blocks reach ALL FOUR cloud HTTP wire protocols
 *    (Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, Google Gemini Native) AND
 *    ACP `acp.prompt` `images` blocks.
 * 3. Historical turn images are stripped on follow-up turns & context handoffs while 100% of
 *    current-turn attached images survive handoff intact.
 * 4. Authenticated `GET /v1/assistant/attachments/:id` enforces viewer Bearer auth (401 on
 *    missing/invalid/host/query-only tokens), serves exact bytes with
 *    `Content-Security-Policy: default-src 'none'; sandbox` & `X-Content-Type-Options: nosniff`,
 *    and blocks traversal IDs.
 * 5. Adversarial uploads (SVG, HTML, ELF/PE executables, spoofed PNG magic bytes, MIME mismatch,
 *    oversized image, oversized batch, >maxImages, path traversal filenames) return HTTP 400 with
 *    zero orphan files left on disk.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  ASSISTANT_ATTACHMENT_LIMITS,
  ASSISTANT_ATTACHMENTS_PREFIX,
  type AssistantItem,
  type Device,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
} from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import {
  ASSISTANT_ATTACHMENT_SECURITY_HEADERS,
  AssistantAttachmentStore,
  sniffRasterImageDimensions,
  sniffVerifiedRasterMime,
} from "../src/assistant/attachments.ts";
import { buildStructuredHandoffPacket } from "../src/assistant/contextHandoff.ts";
import { makeLlm, type ContentBlock, type Llm, type LlmRequest, type LlmResult } from "../src/assistant/llm.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

// Valid minimal 1x1 PNG (67 bytes)
const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

// Valid minimal JPEG with SOF0 (2x3) + EOI
const VALID_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x03, 0x00, 0x02, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xd9,
]);

// Valid minimal 1x1 GIF89a
const VALID_GIF_BYTES = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x04, 0x00, 0x05, 0x00, 0x80, 0x00, 0x00,
  0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x05, 0x00, 0x00,
  0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
]);

// Valid minimal WebP VP8L header (6x7)
const VALID_WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c,
  0x0e, 0x00, 0x00, 0x00, 0x2f,
  // 14-bit (width-1)=5, 14-bit (height-1)=6 => 5 | (6 << 14) = 0x00018005
  0x05, 0x80, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

const WAIT_TIMEOUT_MS = 5_000;
const WAIT_POLL_MS = 15;
const OVERSIZED_EXTRA_BYTES = 1024;
const BATCH_CHUNK_BYTES = Math.floor(ASSISTANT_ATTACHMENT_LIMITS.maxTotalBytes / 3) + 64 * 1024;

function makeTextReply(text: string): LlmResult {
  return { content: [{ type: "text", text }], stopReason: "end_turn", model: "test-vision" };
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = WAIT_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
  }
  throw new Error("timed out waiting for multimodal test condition");
}

async function readHttpBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function makeWireMockServer(): Promise<{
  server: Server;
  baseUrl: string;
  captured: Array<{ path: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const raw = await readHttpBody(req);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const path = req.url ?? "/";
    captured.push({ path, body: parsed });

    if (path.includes("/v1/messages")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        [
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "anthropic-vision-ok" } })}\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n`,
        ].join("\n"),
      );
      return;
    }

    if (path.includes("/chat/completions")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        [
          `data: ${JSON.stringify({ choices: [{ delta: { content: "openai-chat-vision-ok" }, finish_reason: null }] })}\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n`,
          `data: [DONE]\n`,
        ].join("\n"),
      );
      return;
    }

    if (path.includes("/responses")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        [
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "openai-responses-vision-ok" })}\n`,
          `data: ${JSON.stringify({ type: "response.completed" })}\n`,
        ].join("\n"),
      );
      return;
    }

    if (path.includes(":streamGenerateContent")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "gemini-vision-ok" }] }, finishReason: "STOP" }] })}\n\n`,
      );
      return;
    }

    res.writeHead(404).end();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        captured,
        close: async () => {
          server.closeAllConnections?.();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

describe("P0 Relay Personal Assistant Real Multimodal Attachments & Security", () => {
  test("magic-byte sniffer & dimension parser accurately verify PNG/JPEG/GIF/WebP and reject SVG/HTML/ELF/PE", () => {
    assert.equal(sniffVerifiedRasterMime(VALID_PNG_BYTES), "image/png");
    assert.deepEqual(sniffRasterImageDimensions(VALID_PNG_BYTES, "image/png"), { width: 1, height: 1 });

    assert.equal(sniffVerifiedRasterMime(VALID_JPEG_BYTES), "image/jpeg");
    assert.deepEqual(sniffRasterImageDimensions(VALID_JPEG_BYTES, "image/jpeg"), { width: 2, height: 3 });

    assert.equal(sniffVerifiedRasterMime(VALID_GIF_BYTES), "image/gif");
    assert.deepEqual(sniffRasterImageDimensions(VALID_GIF_BYTES, "image/gif"), { width: 4, height: 5 });

    assert.equal(sniffVerifiedRasterMime(VALID_WEBP_BYTES), "image/webp");
    assert.deepEqual(sniffRasterImageDimensions(VALID_WEBP_BYTES, "image/webp"), { width: 6, height: 7 });

    assert.equal(sniffVerifiedRasterMime(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")), null);
    assert.equal(sniffVerifiedRasterMime(Buffer.from("<!doctype html><script>alert(1)</script>")), null);
    assert.equal(sniffVerifiedRasterMime(Buffer.from("\x7fELF\x02\x01\x01\x00")), null);
    assert.equal(sniffVerifiedRasterMime(Buffer.from("MZ\x90\x00\x03\x00")), null);
    assert.equal(sniffVerifiedRasterMime(Buffer.from("#!/bin/sh\nrm -rf /")), null);
  });

  test("pure-image turn, mixed turn, 4-image batch, disk persistence without SQLite base64 bloat, and authenticated CSP-sandboxed download", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-relay-multimodal-e2e-"));
    const dbPath = join(dir, "relay.db");
    const observedRequests: LlmRequest[] = [];
    const mockLlm: Llm = async (req) => {
      observedRequests.push(req);
      const latest = req.messages[req.messages.length - 1];
      const imgCount = Array.isArray(latest?.content)
        ? latest.content.filter((b) => b.type === "image").length
        : 0;
      return makeTextReply(`已看到 ${imgCount} 张图片`);
    };

    let relay: Relay | undefined;
    try {
      relay = new Relay({ dbPath, adminToken: "admin-secret", llm: mockLlm });
      const port = await relay.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const viewer = relay.store.createDevice({ name: "Test Viewer", kind: "viewer", platform: "macos" });
      const host = relay.store.createDevice({ name: "Test Host", kind: "host", platform: "darwin" });

      // 1. Pure-image message (empty text!) -> HTTP 200 and real image block reaches LLM
      const pureRes = await fetch(`${base}/v1/assistant/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${viewer.token}`,
        },
        body: JSON.stringify({
          text: "",
          images: [{ name: "shot.png", mime: "image/png", data: VALID_PNG_BYTES.toString("base64") }],
        }),
      });
      assert.equal(pureRes.status, 200);
      const pureJson = (await pureRes.json()) as { item: AssistantItem };
      assert.equal(pureJson.item.text, "");
      assert.equal(pureJson.item.attachments?.length, 1);
      const att0 = pureJson.item.attachments![0]!;
      assert.equal(att0.kind, "image");
      assert.equal(att0.name, "shot.png");
      assert.equal(att0.mime, "image/png");
      assert.equal(att0.size, VALID_PNG_BYTES.length);
      assert.equal(att0.width, 1);
      assert.equal(att0.height, 1);
      assert.equal(att0.url, `${ASSISTANT_ATTACHMENTS_PREFIX}/${att0.id}`);
      assert.equal("previewUrl" in att0, false, "Relay must never store client previewUrl or raw base64 in item JSON");

      await waitFor(() => (observedRequests.length >= 1 ? observedRequests[0] : undefined));
      const req0 = observedRequests[0]!;
      const last0 = req0.messages[req0.messages.length - 1]!;
      assert.ok(Array.isArray(last0.content), "pure-image user message must carry ContentBlock[]");
      const blocks0 = last0.content as ContentBlock[];
      const imgBlocks0 = blocks0.filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image");
      assert.equal(imgBlocks0.length, 1);
      assert.equal(imgBlocks0[0]!.mimeType, "image/png");
      assert.equal(imgBlocks0[0]!.data, VALID_PNG_BYTES.toString("base64"));

      // Verify SQLite assistant_items JSON does NOT contain raw base64 image bytes
      const storedRaw = JSON.stringify(relay.store.listAssistantItems<AssistantItem>(20));
      assert.equal(storedRaw.includes(VALID_PNG_BYTES.toString("base64")), false, "SQLite item JSON must not embed raw base64");

      // Wait for assistant reply to settle before next turn
      await waitFor(() => relay!.assistant.state().items.find((it) => it.role === "assistant" && it.text.includes("已看到 1 张图片")));

      // 2. Mixed text + 4-image batch (PNG + JPEG + WebP + GIF)
      const fourRes = await fetch(`${base}/v1/assistant/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${viewer.token}`,
        },
        body: JSON.stringify({
          text: "请对比这 4 张图",
          images: [
            { name: "a.png", mime: "image/png", data: VALID_PNG_BYTES.toString("base64") },
            { name: "b.jpg", mime: "image/jpeg", data: VALID_JPEG_BYTES.toString("base64") },
            { name: "c.webp", mime: "image/webp", data: VALID_WEBP_BYTES.toString("base64") },
            { name: "d.gif", mime: "image/gif", data: VALID_GIF_BYTES.toString("base64") },
          ],
        }),
      });
      assert.equal(fourRes.status, 200);
      const fourJson = (await fourRes.json()) as { item: AssistantItem };
      assert.equal(fourJson.item.text, "请对比这 4 张图");
      assert.equal(fourJson.item.attachments?.length, 4);

      await waitFor(() => (observedRequests.length >= 2 ? observedRequests[1] : undefined));
      const req1 = observedRequests[1]!;
      // Historical turn 1's image must NOT be re-loaded as base64; only turn 2's 4 images are sent!
      const allImgBlocksInReq1 = req1.messages.flatMap((m) =>
        Array.isArray(m.content) ? m.content.filter((b) => b.type === "image") : [],
      );
      assert.equal(allImgBlocksInReq1.length, 4, "Historical turn images must be stripped while all 4 current-turn images are sent");
      assert.deepEqual(
        allImgBlocksInReq1.map((b) => (b as Extract<ContentBlock, { type: "image" }>).mimeType),
        ["image/png", "image/jpeg", "image/webp", "image/gif"],
      );
      // Verify handoff compatibility: older image stripped while current-turn 4 images survive 100%
      const handoff = buildStructuredHandoffPacket([
        { role: "user", content: [{ type: "text", text: "旧图" }, { type: "image", mimeType: "image/png", data: VALID_PNG_BYTES.toString("base64") }] },
        { role: "assistant", content: "看完了旧图" },
        req1.messages[req1.messages.length - 1]!,
      ]);
      assert.equal(handoff.strippedImages, 1);
      const retainedFinal = handoff.nextMessages[handoff.nextMessages.length - 1]!;
      assert.ok(Array.isArray(retainedFinal.content));
      assert.equal(retainedFinal.content.filter((b) => b.type === "image").length, 4);

      // 3. Authenticated GET /v1/assistant/attachments/:id checks
      const okDownload = await fetch(`${base}${att0.url}`, {
        headers: { authorization: `Bearer ${viewer.token}` },
      });
      assert.equal(okDownload.status, 200);
      assert.equal(okDownload.headers.get("content-type"), "image/png");
      assert.equal(okDownload.headers.get("content-security-policy"), ASSISTANT_ATTACHMENT_SECURITY_HEADERS.csp);
      assert.equal(okDownload.headers.get("x-content-type-options"), ASSISTANT_ATTACHMENT_SECURITY_HEADERS.noSniff);
      const downloadedBytes = Buffer.from(await okDownload.arrayBuffer());
      assert.deepEqual(downloadedBytes, VALID_PNG_BYTES);

      // Unauthenticated -> 401
      const noAuth = await fetch(`${base}${att0.url}`);
      assert.equal(noAuth.status, 401);

      // Invalid token -> 401
      const badAuth = await fetch(`${base}${att0.url}`, {
        headers: { authorization: "Bearer invalid-token" },
      });
      assert.equal(badAuth.status, 401);

      // Host device token (non-viewer privilege boundary) -> 401
      const hostAuth = await fetch(`${base}${att0.url}`, {
        headers: { authorization: `Bearer ${host.token}` },
      });
      assert.equal(hostAuth.status, 401);

      // Query-string token without Bearer header -> 401 (prevents token leakage in URLs)
      const queryOnly = await fetch(`${base}${att0.url}?token=${encodeURIComponent(viewer.token)}`);
      assert.equal(queryOnly.status, 401);

      // Path traversal ID -> 400
      const traversalDownload = await fetch(`${base}${ASSISTANT_ATTACHMENTS_PREFIX}/..%2F..%2Frelay.db`, {
        headers: { authorization: `Bearer ${viewer.token}` },
      });
      assert.equal(traversalDownload.status, 400);

      // Non-existent valid-format ID -> 404
      const missingDownload = await fetch(
        `${base}${ASSISTANT_ATTACHMENTS_PREFIX}/att_${"0".repeat(32)}`,
        { headers: { authorization: `Bearer ${viewer.token}` } },
      );
      assert.equal(missingDownload.status, 404);
    } finally {
      await relay?.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
    }
  });

  test("delivers all 4 real multimodal image blocks across Anthropic, OpenAI Chat, OpenAI Responses, Gemini, and ACP", async () => {
    const mockWire = await makeWireMockServer();
    const dir = mkdtempSync(join(tmpdir(), "hp-relay-4proto-vision-"));
    const store = new Store(join(dir, "relay.db"));
    const attachments = new AssistantAttachmentStore({ store, dbPath: join(dir, "relay.db") });

    try {
      const saved = attachments.saveImageBatch([
        { name: "one.png", mime: "image/png", data: VALID_PNG_BYTES.toString("base64") },
        { name: "two.jpg", mime: "image/jpeg", data: VALID_JPEG_BYTES.toString("base64") },
        { name: "three.webp", mime: "image/webp", data: VALID_WEBP_BYTES.toString("base64") },
        { name: "four.gif", mime: "image/gif", data: VALID_GIF_BYTES.toString("base64") },
      ]);
      assert.equal(saved.length, 4);

      const loadedBlocks: ContentBlock[] = [
        { type: "text", text: "分析四张图" },
        ...saved.map((att) => {
          const img = attachments.readImageBase64(att.id);
          assert.ok(img);
          return { type: "image" as const, mimeType: img.mimeType, data: img.data };
        }),
      ];

      const protocols: Array<{
        protocol: "anthropic" | "openai" | "openai-responses" | "gemini";
        verify: (body: Record<string, unknown>) => void;
      }> = [
        {
          protocol: "anthropic",
          verify: (body) => {
            const msgs = body.messages as Array<{ content: Array<Record<string, unknown>> }>;
            const imgs = msgs[0]!.content.filter((b) => b.type === "image");
            assert.equal(imgs.length, 4);
            assert.deepEqual(
              imgs.map((b) => (b.source as Record<string, unknown>).media_type),
              ["image/png", "image/jpeg", "image/webp", "image/gif"],
            );
          },
        },
        {
          protocol: "openai",
          verify: (body) => {
            const msgs = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
            const user = msgs.find((m) => m.role === "user")!;
            const imgs = user.content.filter((b) => b.type === "image_url");
            assert.equal(imgs.length, 4);
            assert.ok(String((imgs[0]!.image_url as Record<string, unknown>).url).startsWith("data:image/png;base64,"));
            assert.ok(String((imgs[3]!.image_url as Record<string, unknown>).url).startsWith("data:image/gif;base64,"));
          },
        },
        {
          protocol: "openai-responses",
          verify: (body) => {
            const input = body.input as Array<{ role: string; content: Array<Record<string, unknown>> }>;
            const user = input.find((m) => m.role === "user")!;
            const imgs = user.content.filter((b) => b.type === "input_image");
            assert.equal(imgs.length, 4);
            assert.ok(String(imgs[1]!.image_url).startsWith("data:image/jpeg;base64,"));
            assert.ok(String(imgs[2]!.image_url).startsWith("data:image/webp;base64,"));
          },
        },
        {
          protocol: "gemini",
          verify: (body) => {
            const contents = body.contents as Array<{ parts: Array<Record<string, unknown>> }>;
            const imgs = contents[0]!.parts.filter((p) => "inlineData" in p);
            assert.equal(imgs.length, 4);
            assert.deepEqual(
              imgs.map((p) => (p.inlineData as Record<string, unknown>).mimeType),
              ["image/png", "image/jpeg", "image/webp", "image/gif"],
            );
          },
        },
      ];

      for (const proto of protocols) {
        mockWire.captured.length = 0;
        const llm = makeLlm({
          targets: [
            {
              provider: `test-${proto.protocol}`,
              protocol: proto.protocol,
              baseUrl: mockWire.baseUrl,
              apiKey: "test-key",
              model: `vision-${proto.protocol}`,
            },
          ],
          firstByteMs: 5_000,
        });
        const res = await llm({
          system: "你是多模态助理",
          messages: [{ role: "user", content: loadedBlocks }],
          tools: [],
        });
        assert.equal(res.stopReason, "end_turn");
        assert.equal(mockWire.captured.length, 1, `${proto.protocol} must dispatch 1 HTTP call`);
        proto.verify(mockWire.captured[0]!.body);
      }

      // 5. ACP bridge end-to-end through Assistant.say() -> acp.prompt with all 4 real AcpPromptImageBlocks
      const hostDevice: Device = {
        id: "host-acp-vision",
        name: "Vision Mac",
        kind: "host",
        platform: "darwin",
        online: true,
        createdAt: 1,
        lastSeenAt: Date.now(),
      };
      let acpReceivedImages: RpcParams<"acp.prompt">["images"];
      let acpReceivedPrompt = "";
      const asst = new Assistant({
        store,
        attachments,
        executionMode: "acp",
        acp: { harness: "codex", deviceId: hostDevice.id, fallbackToModel: false },
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(
            _deviceId: string,
            method: M,
            params: RpcParams<M>,
          ): Promise<RpcResult<M>> => {
            if (method === "acp.prompt") {
              const p = params as RpcParams<"acp.prompt">;
              acpReceivedImages = p.images;
              acpReceivedPrompt = p.prompt;
              return { ok: true, text: "acp-4-images-ok" } as RpcResult<M>;
            }
            throw new Error(`unexpected rpc ${method}`);
          },
        },
      });
      try {
        asst.say("", { id: "v1", name: "Phone" }, undefined, saved);
        await waitFor(() =>
          asst.state().items.find((it) => it.role === "assistant" && it.text.includes("acp-4-images-ok")),
        );
        assert.ok(acpReceivedPrompt.length > 0, "pure-image ACP turn must still pass a non-empty prompt");
        assert.equal(acpReceivedImages?.length, 4, "ACP must receive all 4 real image blocks");
        assert.deepEqual(
          acpReceivedImages!.map((b) => b.mimeType),
          ["image/png", "image/jpeg", "image/webp", "image/gif"],
        );
        assert.equal(acpReceivedImages![0]!.data, VALID_PNG_BYTES.toString("base64"));
      } finally {
        asst.close();
      }
    } finally {
      attachments.close();
      store.close();
      await mockWire.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
    }
  });

  test("adversarial uploads (SVG/HTML/ELF/spoofed PNG/MIME mismatch/oversized/too many/traversal) all return 400 with 0 orphan files on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-relay-multimodal-adv-"));
    const dbPath = join(dir, "relay.db");
    const attDir = join(dir, "assistant-attachments");

    let relay: Relay | undefined;
    try {
      relay = new Relay({
        dbPath,
        assistantAttachmentsDir: attDir,
        adminToken: "admin-secret",
        llm: async () => makeTextReply("ok"),
      });
      const port = await relay.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const viewer = relay.store.createDevice({ name: "Adv Viewer", kind: "viewer", platform: "macos" });

      const postMsg = (payload: Record<string, unknown>) =>
        fetch(`${base}/v1/assistant/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${viewer.token}`,
          },
          body: JSON.stringify(payload),
        });

      const oversizedPng = Buffer.concat([
        VALID_PNG_BYTES,
        Buffer.alloc(ASSISTANT_ATTACHMENT_LIMITS.maxImageBytes + OVERSIZED_EXTRA_BYTES, 0x41),
      ]);
      const largeValidChunkPng = Buffer.concat([
        VALID_PNG_BYTES,
        Buffer.alloc(BATCH_CHUNK_BYTES - VALID_PNG_BYTES.length, 0x42),
      ]);

      const cases: Array<{ label: string; payload: Record<string, unknown> }> = [
        { label: "empty text and no images", payload: { text: "   " } },
        {
          label: "SVG MIME upload",
          payload: {
            text: "",
            images: [{ name: "xss.svg", mime: "image/svg+xml", data: Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64") }],
          },
        },
        {
          label: "HTML MIME upload",
          payload: {
            text: "",
            images: [{ name: "page.html", mime: "text/html", data: Buffer.from("<!doctype html><script>alert(1)</script>").toString("base64") }],
          },
        },
        {
          label: "ELF binary disguised as PNG",
          payload: {
            text: "",
            images: [{ name: "elf.png", mime: "image/png", data: Buffer.from("\x7fELF\x02\x01\x01\x00\x00\x00").toString("base64") }],
          },
        },
        {
          label: "SVG payload disguised as image/png",
          payload: {
            text: "",
            images: [{ name: "fake.png", mime: "image/png", data: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64") }],
          },
        },
        {
          label: "JPEG bytes declared as image/png (magic mismatch)",
          payload: {
            text: "",
            images: [{ name: "wrong.png", mime: "image/png", data: VALID_JPEG_BYTES.toString("base64") }],
          },
        },
        {
          label: "path traversal filename ../",
          payload: {
            text: "",
            images: [{ name: "../../etc/passwd.png", mime: "image/png", data: VALID_PNG_BYTES.toString("base64") }],
          },
        },
        {
          label: "absolute unix path filename",
          payload: {
            text: "",
            images: [{ name: "/etc/shadow.png", mime: "image/png", data: VALID_PNG_BYTES.toString("base64") }],
          },
        },
        {
          label: "dangerous .svg extension with real PNG bytes",
          payload: {
            text: "",
            images: [{ name: "tricky.svg", mime: "image/png", data: VALID_PNG_BYTES.toString("base64") }],
          },
        },
        {
          label: "oversized single image (> maxImageBytes)",
          payload: {
            text: "",
            images: [{ name: "huge.png", mime: "image/png", data: oversizedPng.toString("base64") }],
          },
        },
        {
          label: "too many images (> maxImages)",
          payload: {
            text: "",
            images: Array.from({ length: ASSISTANT_ATTACHMENT_LIMITS.maxImages + 1 }, (_, i) => ({
              name: `img-${i}.png`,
              mime: "image/png",
              data: VALID_PNG_BYTES.toString("base64"),
            })),
          },
        },
        {
          label: "total batch exceeds maxTotalBytes",
          payload: {
            text: "",
            images: Array.from({ length: 3 }, (_, i) => ({
              name: `chunk-${i}.png`,
              mime: "image/png",
              data: largeValidChunkPng.toString("base64"),
            })),
          },
        },
        {
          label: "atomic batch rollback (1 valid + 1 spoofed)",
          payload: {
            text: "atomic",
            images: [
              { name: "good.png", mime: "image/png", data: VALID_PNG_BYTES.toString("base64") },
              { name: "bad.png", mime: "image/png", data: Buffer.from("<html>nope</html>").toString("base64") },
            ],
          },
        },
      ];

      for (const c of cases) {
        const res = await postMsg(c.payload);
        assert.equal(res.status, 400, `Expected HTTP 400 for adversarial case "${c.label}", got ${res.status}`);
      }

      // Zero orphan files written to disk across all rejected cases!
      assert.deepEqual(
        readdirSync(attDir),
        [],
        "Adversarial & failed-batch uploads must leave 0 orphan files in assistant-attachments dir",
      );
    } finally {
      await relay?.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
    }
  });
});
