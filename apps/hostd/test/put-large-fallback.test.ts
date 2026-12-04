import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { DIRECT_PUT_PREFIX } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { ChunkedPutManager, HC_PUT_MAX_BYTES, isHcPutSizeLimitError } from "../src/put.ts";

function makeDeterministicBuffer(size: number, seedByte: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  // Fill header + tail + periodic strides deterministically (fast even for >8 MB buffers)
  buf.fill(seedByte);
  for (let i = 0; i < Math.min(256, size); i += 1) {
    buf[i] = (seedByte + i) & 0xff;
  }
  if (size > 16) {
    buf.write("FTYPMP42", 0, "ascii");
    buf.write("MOOVTAIL", size - 8, "ascii");
  }
  return buf;
}

function makeFakeHttpReq(
  token: string,
  payload: Buffer,
  remoteAddress = "127.0.0.1",
): { req: http.IncomingMessage; res: http.ServerResponse; done: Promise<{ status: number; body: string }> } {
  const stream = Readable.from([payload]) as unknown as http.IncomingMessage;
  stream.method = "POST";
  stream.url = `${DIRECT_PUT_PREFIX}/${encodeURIComponent(token)}`;
  Object.defineProperty(stream, "socket", { value: { remoteAddress }, configurable: true });
  let status = 0;
  let body = "";
  let resolveDone!: (v: { status: number; body: string }) => void;
  const done = new Promise<{ status: number; body: string }>((r) => {
    resolveDone = r;
  });
  const res = {
    setHeader() {},
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += chunk.toString();
      resolveDone({ status, body });
      return this;
    },
  } as unknown as http.ServerResponse;
  return { req: stream, res, done };
}

test("isHcPutSizeLimitError identifies hc put 8 MB limit rejections without false positives", () => {
  assert.equal(
    isHcPutSizeLimitError(
      new Error('hc put failed: {"error":{"hint":"see `hc schema`","kind":"invalid_params","message":"at most 8 MB per put"}}'),
    ),
    true,
  );
  assert.equal(isHcPutSizeLimitError(new Error("unrecognized subcommand 'put'")), false);
  assert.equal(isHcPutSizeLimitError(new Error("permission denied")), false);
});

test("ChunkedPutManager handles exact 8 MB via hc put and bypasses hc put for 8 MB + 1 B and 16 MB+ videos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-put-large-"));
  const logs: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
  let hcCalls = 0;
  try {
    const mgr = new ChunkedPutManager({
      filesDir: () => dir,
      putThroughHc: async (_localId, filePath) => {
        hcCalls += 1;
        const size = statSync(filePath).size;
        if (size > HC_PUT_MAX_BYTES) {
          throw new Error('hc put failed: {"error":{"kind":"invalid_params","message":"at most 8 MB per put"}}');
        }
        return `/hc-managed/${filePath.split("/").pop()}`;
      },
      onLog: (level, msg, data) => logs.push({ level, msg, data }),
    });

    // 1. Exact 8 MB boundary (8_388_608 bytes): allowed through hc put
    const exactBuf = makeDeterministicBuffer(HC_PUT_MAX_BYTES, 0x11);
    const exactSession = await mgr.begin({
      agentKey: "dev/hc:t1",
      source: "hc",
      localId: "t1",
      name: "exact-8mb.mp4",
      mime: "video/mp4",
      totalBytes: exactBuf.byteLength,
    });
    const exactReq = makeFakeHttpReq(exactSession.directToken, exactBuf, "127.0.0.1");
    assert.equal(await mgr.handleHttpRequest(exactReq.req, exactReq.res), true);
    const exactResp = await exactReq.done;
    assert.equal(exactResp.status, 200);
    const exactFin = await mgr.finish(exactSession.uploadId);
    assert.ok(exactFin.path.startsWith("/hc-managed/"), `expected hc-managed path, got ${exactFin.path}`);
    assert.equal(hcCalls, 1);

    // 2. 8 MB + 1 byte (8_388_609 bytes): MUST bypass hc put (0 hc calls) and land atomically in filesDir
    const overBuf = makeDeterministicBuffer(HC_PUT_MAX_BYTES + 1, 0x22);
    const overSession = await mgr.begin({
      agentKey: "dev/hc:t1",
      source: "hc",
      localId: "t1",
      name: "over-8mb.mp4",
      mime: "video/mp4",
      totalBytes: overBuf.byteLength,
    });
    const overReq = makeFakeHttpReq(overSession.directToken, overBuf, "127.0.0.1");
    assert.equal(await mgr.handleHttpRequest(overReq.req, overReq.res), true);
    const overResp = await overReq.done;
    assert.equal(overResp.status, 200);
    const overFin = await mgr.finish(overSession.uploadId);
    assert.equal(hcCalls, 1, "files > 8 MB must bypass hc put completely");
    assert.ok(overFin.path.startsWith(dir), `expected local filesDir path, got ${overFin.path}`);
    assert.equal(statSync(overFin.path).size, HC_PUT_MAX_BYTES + 1);
    const landedBytes = readFileSync(overFin.path);
    assert.equal(landedBytes.subarray(0, 8).toString("ascii"), "FTYPMP42");
    assert.equal(landedBytes.subarray(landedBytes.length - 8).toString("ascii"), "MOOVTAIL");

    // 3. Large 18 MB video streamed over non-loopback HTTP: lands cleanly without hc put crash
    const bigSize = 18 * 1024 * 1024;
    const bigBuf = makeDeterministicBuffer(bigSize, 0x33);
    const bigSession = await mgr.begin({
      agentKey: "dev/hc:t1",
      source: "hc",
      localId: "t1",
      name: "demo-recording.mov",
      mime: "video/quicktime",
      totalBytes: bigSize,
    });
    const bigReq = makeFakeHttpReq(bigSession.directToken, bigBuf, "192.168.1.42");
    assert.equal(await mgr.handleHttpRequest(bigReq.req, bigReq.res), true);
    assert.equal((await bigReq.done).status, 200);
    const bigFin = await mgr.finish(bigSession.uploadId);
    assert.equal(hcCalls, 1);
    assert.equal(statSync(bigFin.path).size, bigSize);

    // 4. Invalid direct-put token returns 404 and logs warning
    const badReq = makeFakeHttpReq("bad-token-404", Buffer.from("x"), "127.0.0.1");
    assert.equal(await mgr.handleHttpRequest(badReq.req, badReq.res), true);
    assert.equal((await badReq.done).status, 404);
    assert.ok(logs.some((l) => l.level === "warn" && l.msg.includes("404")));

    // Structured logging captures transport, bytes, ms, and fallbackReason
    assert.ok(logs.some((l) => l.msg.startsWith("direct-put received") && l.data?.transport === "loopback-http"));
    assert.ok(logs.some((l) => l.msg.startsWith("direct-put received") && l.data?.transport === "http-direct"));
    assert.ok(
      logs.some(
        (l) =>
          l.msg === "chunkedPut.finish" &&
          l.data?.via === "local-files-dir" &&
          l.data?.fallbackReason === "exceeds_hc_8mb_limit" &&
          l.data?.bytes === HC_PUT_MAX_BYTES + 1,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChunkedPutManager falls back to local filesDir if hc put rejects even a small file with size-limit error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-put-fallback-"));
  const logs: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
  try {
    const mgr = new ChunkedPutManager({
      filesDir: () => dir,
      putThroughHc: async () => {
        throw new Error('hc put failed: {"error":{"kind":"invalid_params","message":"at most 8 MB per put"}}');
      },
      onLog: (level, msg, data) => logs.push({ level, msg, data }),
    });
    const session = await mgr.begin({
      agentKey: "dev/hc:t2",
      source: "hc",
      localId: "t2",
      name: "clip.mp4",
      mime: "video/mp4",
      totalBytes: 1024,
    });
    await mgr.writeChunk(session.uploadId, 0, makeDeterministicBuffer(1024, 0x44).toString("base64"));
    const fin = await mgr.finish(session.uploadId);
    assert.ok(fin.path.startsWith(dir));
    assert.equal(statSync(fin.path).size, 1024);
    assert.ok(logs.some((l) => l.msg === "chunkedPut.finish" && l.data?.fallbackReason === "hc_put_size_limit"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Host terminal.put falls back on hc size-limit error and mirrors warnings/errors/slow-RPCs/files logs to daemon log sink", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-host-put-log-"));
  const daemonLines: string[] = [];
  const host = new Host({
    config: {
      server: "https://pocket.example.com",
      token: "tok",
      deviceId: "host-local-1",
      name: "local-test-host",
    },
    log: (m) => daemonLines.push(m),
    directBootstrapPath: null,
  });
  host.filesDir = dir;
  host.agents = [
    {
      key: "host-local-1/hc:term-1",
      deviceId: "host-local-1",
      source: "hc",
      localId: "term-1",
      name: "agent",
      harness: "claude",
      isShell: false,
      cwd: dir,
      status: "idle",
      updatedAt: Date.now(),
    },
  ];
  host.hc.put = async () => {
    throw new Error('hc put failed: {"error":{"kind":"invalid_params","message":"at most 8 MB per put"}}');
  };

  try {
    const replies: Array<{ result?: unknown; error?: { code: string; message: string } }> = [];
    const handleRpc = (
      host as unknown as {
        handleRpc: (
          frame: { type: "rpc"; id: string; from: string; method: string; params: unknown },
          reply: (x: { result?: unknown; error?: { code: string; message: string } }) => void,
        ) => Promise<void>;
      }
    ).handleRpc.bind(host);

    // 1. terminal.put fallback on hc size-limit error succeeds and writes to daemon log sink
    await handleRpc(
      {
        type: "rpc",
        id: "r1",
        from: "viewer-1",
        method: "terminal.put",
        params: {
          agent: "host-local-1/hc:term-1",
          files: [{ name: "clip.mp4", mime: "video/mp4", data: makeDeterministicBuffer(512, 0x55).toString("base64") }],
        },
      },
      (x) => replies.push(x),
    );
    assert.equal(replies.length, 1);
    assert.equal(replies[0]!.error, undefined);
    const paths = (replies[0]!.result as { paths: string[] }).paths;
    assert.equal(paths.length, 1);
    assert.ok(paths[0]!.startsWith(dir));
    assert.equal(statSync(paths[0]!).size, 512);
    assert.ok(
      daemonLines.some((l) => l.includes("[files.info]") && l.includes("files.put.done") && l.includes("hc_put_size_limit")),
      `expected daemon log sink to capture files.put.done fallback; got: ${daemonLines.join(" | ")}`,
    );

    // 2. Failed terminal.putFinish mirrors warning/error to daemon log sink (never silent)
    await handleRpc(
      {
        type: "rpc",
        id: "r2",
        from: "viewer-1",
        method: "terminal.putFinish",
        params: { uploadId: "non-existent-upload-id" },
      },
      (x) => replies.push(x),
    );
    assert.ok(replies[1]!.error, "missing uploadId must error");
    assert.ok(
      daemonLines.some((l) => l.includes("terminal.putFinish") && l.includes("failed")),
      `expected daemon log sink to mirror failed terminal.putFinish; got: ${daemonLines.join(" | ")}`,
    );

    // 3. Slow RPC (>= 1000ms) via note() mirrors to daemon log sink
    host.note("info", "rpc", "browser.act from viewer ok", { ms: 1250 });
    assert.ok(
      daemonLines.some((l) => l.includes("[rpc.info]") && l.includes("browser.act") && l.includes("1250")),
      "slow RPCs >= 1000ms must mirror to daemon log sink",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
