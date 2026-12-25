/**
 * End-to-End Integration & Destructive Concurrency Stress Test for Issue #116:
 * Wires the REAL mobile large-file upload engine (`apps/mobile/src/lib/mobileFileUpload.ts`)
 * directly against the REAL hostd `ChunkedPutManager` and `checkFiles`/`putLocal`
 * (`apps/hostd/src/put.ts`) over a REAL ephemeral loopback HTTP server (`127.0.0.1:0`).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { checkFiles, ChunkedPutManager, putLocal } from "../../apps/hostd/src/put.ts";
import {
  MOBILE_UPLOAD_CONCURRENCY,
  uploadMobileLargeFile,
  type MobileLargeFileSource,
} from "../../apps/mobile/src/lib/mobileFileUpload.ts";

function createSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeDeterministicBuffer(size: number, seed: number): Buffer {
  const rng = createSeededRng(seed);
  const buf = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i += 1) {
    buf[i] = Math.floor(rng() * 256);
  }
  return buf;
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

describe("E2E: Mobile uploadMobileLargeFile <-> real hostd ChunkedPutManager & checkFiles", () => {
  test("P0 real checkFiles + putLocal lands mixed JPEG, PDF, Markdown, JSON, ZIP & special CJK filenames cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hp-116-p0-e2e-"));
    try {
      const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
      const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj <<>> endobj\n", "utf8");
      const mdBytes = Buffer.from("# Notes\n\n- item 1\n", "utf8");
      const jsonBytes = Buffer.from(JSON.stringify({ ok: true, issue: 116 }), "utf8");
      const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
      const fallbackBytes = Buffer.from("not actually a png", "utf8");

      const checked = checkFiles([
        { name: "photo.jpg", mime: "image/jpeg", data: jpegBytes.toString("base64") },
        { name: "会议纪要 (终版) #1.pdf", mime: "application/pdf", data: pdfBytes.toString("base64") },
        { name: "README.md", mime: "text/markdown", data: mdBytes.toString("base64") },
        { name: "config.json", mime: "application/json", data: jsonBytes.toString("base64") },
        { name: "archive.zip", mime: "application/zip", data: zipBytes.toString("base64") },
        { name: "../../fake.png", mime: "application/octet-stream", data: fallbackBytes.toString("base64") },
      ]);

      assert.equal(checked.length, 6);
      assert.ok(checked[1]!.name.endsWith(".pdf"), "CJK pdf keeps .pdf extension");
      assert.equal(checked[5]!.name, "fake.png");

      const landed = await putLocal(checked, "term-e2e", dir);
      assert.equal(landed.length, 6);
      assert.deepEqual(await readFile(landed[0]!), jpegBytes);
      assert.deepEqual(await readFile(landed[1]!), pdfBytes);
      assert.deepEqual(await readFile(landed[2]!), mdBytes);
      assert.deepEqual(await readFile(landed[3]!), jsonBytes);
      assert.deepEqual(await readFile(landed[4]!), zipBytes);
      assert.deepEqual(await readFile(landed[5]!), fallbackBytes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("P1 real Direct HTTP streaming + real concurrent putChunk fallback + abort cleanup + 8-way concurrency storm", async () => {
    const filesDir = await mkdtemp(join(tmpdir(), "hp-116-p1-e2e-"));
    const manager = new ChunkedPutManager({
      filesDir: () => filesDir,
      putThroughHc: async () => {
        throw new Error("hc not used in herdr mode");
      },
    });
    const server = createServer((req, res) => {
      void manager.handleHttpRequest(req, res).then((handled) => {
        if (!handled && !res.headersSent) {
          res.writeHead(404);
          res.end();
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const port = addr.port;

    const makeRpcBridge = () => async (
      _deviceId: string,
      method: "terminal.putBegin" | "terminal.putChunk" | "terminal.putFinish" | "terminal.putAbort",
      params: Record<string, unknown>,
    ) => {
      if (method === "terminal.putBegin") {
        return manager.begin({
          agentKey: String(params.agent),
          source: "herdr",
          localId: "term-p1",
          name: String(params.name),
          mime: typeof params.mime === "string" ? params.mime : undefined,
          totalBytes: Number(params.totalBytes),
        });
      }
      if (method === "terminal.putChunk") {
        return manager.writeChunk(String(params.uploadId), Number(params.index), String(params.data));
      }
      if (method === "terminal.putFinish") {
        return manager.finish(String(params.uploadId));
      }
      if (method === "terminal.putAbort") {
        return manager.abort(String(params.uploadId));
      }
      throw new Error(`unknown ${method}`);
    };

    try {
      // 1. Direct HTTP streaming (8 MiB binary payload) -> real hostd handleHttpRequest -> finish
      const directPayload = makeDeterministicBuffer(8 * 1024 * 1024 + 17, 0x11601);
      const directSource: MobileLargeFileSource = {
        name: "direct-8mb.zip",
        mime: "application/zip",
        bytes: directPayload.length,
        uri: "file:///virtual/direct-8mb.zip",
      };
      const directRes = await uploadMobileLargeFile("dev-e2e", "dev-e2e:term-p1", directSource, {
        rpcCall: makeRpcBridge() as never,
        readChunkBase64: async () => {
          throw new Error("direct upload should not read chunks");
        },
        getDirectEndpoint: () => ({ addr: "127.0.0.1", port }),
        directUpload: async (url, _file, _uploadId, onProgress) => {
          const resp = await fetch(url, { method: "POST", body: directPayload });
          onProgress(directPayload.length, directPayload.length);
          const json = (await resp.json().catch(() => ({}))) as { receivedBytes?: number };
          return { ok: resp.ok, status: resp.status, receivedBytes: json.receivedBytes ?? 0 };
        },
      });
      assert.equal(directRes.mode, "direct");
      assert.equal(sha256(await readFile(directRes.path)), sha256(directPayload));

      // 2. Direct HTTP failure -> automatic 4-lane concurrent terminal.putChunk fallback with real zero-hole verification
      const chunkPayload = makeDeterministicBuffer(6 * 1024 * 1024 + 513, 0x11602);
      const chunkSource: MobileLargeFileSource = {
        name: "fallback-6mb.pdf",
        mime: "application/pdf",
        bytes: chunkPayload.length,
        uri: "file:///virtual/fallback-6mb.pdf",
      };
      const chunkRes = await uploadMobileLargeFile("dev-e2e", "dev-e2e:term-p1", chunkSource, {
        rpcCall: makeRpcBridge() as never,
        concurrency: MOBILE_UPLOAD_CONCURRENCY,
        readChunkBase64: async (_file, offset, length) =>
          chunkPayload.subarray(offset, offset + length).toString("base64"),
        getDirectEndpoint: () => ({ addr: "127.0.0.1", port }),
        directUpload: async () => ({ ok: false, status: 502, receivedBytes: 0, error: "HTTP 502" }),
      });
      assert.equal(chunkRes.mode, "relay");
      assert.equal(sha256(await readFile(chunkRes.path)), sha256(chunkPayload));

      // 3. Mid-upload abort cleans up ChunkedPutManager staging session completely
      const abortCtrl = new AbortController();
      const abortPayload = makeDeterministicBuffer(6 * 1024 * 1024, 0x11603);
      let chunkReads = 0;
      await assert.rejects(
        () =>
          uploadMobileLargeFile(
            "dev-e2e",
            "dev-e2e:term-p1",
            { name: "aborted.bin", mime: "application/octet-stream", bytes: abortPayload.length, uri: "file:///virtual/aborted.bin" },
            {
              rpcCall: makeRpcBridge() as never,
              concurrency: 2,
              readChunkBase64: async (_f, offset, length) => {
                chunkReads += 1;
                if (chunkReads === 1) abortCtrl.abort();
                return abortPayload.subarray(offset, offset + length).toString("base64");
              },
            },
            undefined,
            abortCtrl.signal,
          ),
        (err: unknown) => (err as { name?: string })?.name === "AbortError",
      );
      assert.equal(manager.hasActiveUploads(), false, "aborted session must be fully cleaned up on hostd");

      // 4. Destructive 8-way concurrency storm (4 direct HTTP + 4 chunked RPC simultaneously, duplicate names)
      const stormJobs = Array.from({ length: 8 }, (_, idx) => {
        const useDirect = idx % 2 === 0;
        const size = (2 * 1024 * 1024) + (idx + 1) * 13_107;
        const buf = makeDeterministicBuffer(size, 0x11610 + idx);
        const src: MobileLargeFileSource = {
          name: "storm-same-name.bin",
          mime: "application/octet-stream",
          bytes: buf.length,
          uri: `file:///virtual/storm-${idx}.bin`,
        };
        return { buf, src, useDirect };
      });

      const stormResults = await Promise.all(
        stormJobs.map(({ buf, src, useDirect }) =>
          uploadMobileLargeFile("dev-e2e", "dev-e2e:term-p1", src, {
            rpcCall: makeRpcBridge() as never,
            concurrency: MOBILE_UPLOAD_CONCURRENCY,
            readChunkBase64: async (_f, offset, length) => buf.subarray(offset, offset + length).toString("base64"),
            ...(useDirect
              ? {
                  getDirectEndpoint: () => ({ addr: "127.0.0.1", port }),
                  directUpload: async (url, _f, _id, onProgress) => {
                    const resp = await fetch(url, { method: "POST", body: buf });
                    onProgress(buf.length, buf.length);
                    return { ok: resp.ok, status: resp.status, receivedBytes: buf.length };
                  },
                }
              : {}),
          }),
        ),
      );

      const landedPaths = new Set(stormResults.map((r) => r.path));
      assert.equal(landedPaths.size, 8, "concurrent duplicate filenames must land at 8 distinct paths");
      for (let i = 0; i < stormJobs.length; i += 1) {
        const landedBuf = await readFile(stormResults[i]!.path);
        assert.equal(sha256(landedBuf), sha256(stormJobs[i]!.buf), `storm file #${i} SHA-256 mismatch`);
      }
      assert.equal(manager.hasActiveUploads(), false, "zero leaked active upload sessions after storm");
    } finally {
      manager.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(filesDir, { recursive: true, force: true });
    }
  });
});
