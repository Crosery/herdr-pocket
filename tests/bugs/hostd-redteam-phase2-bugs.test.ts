/**
 * Adversarial Red-Team Phase 2 Attack Suite (Hostd — post-merge v0.2.88).
 *
 * Re-attacks the merged v0.2.88 fixes across `CdpSession`, `ChunkedPutManager`,
 * and `Host` with real runtime WebSocket/HTTP execution (ZERO regex theater):
 *
 * - B-RT2-01 (CRACK): `CdpSession.dropBlankFrame` zeroes `this.transitionStartedAt = 0`
 *   on the first non-blank frame even while `this.isLoading === true`. In real
 *   Chromium navigations, a pre-commit compositor frame of the OLD page arrives
 *   during HTTP fetch BEFORE document commit, disarming blank-frame suppression
 *   and letting subsequent pure-white blank frames leak straight to the user!
 * - B-RT2-02 (CHAOS): `ChunkedPutManager` & `Host.terminal.put` extreme boundary,
 *   traversal/metacharacter sanitization, multi-file partial fallback, hostd
 *   mid-upload restart orphan handling, and 10x concurrent 9 MB upload stress.
 *
 * Paired ledger: `tests/bugs/hostd-redteam-phase2-bugs.md`.
 *
 * Run:
 *   node --test tests/bugs/hostd-redteam-phase2-bugs.test.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = process.env.HERDR_POCKET_ROOT
  ? path.resolve(process.env.HERDR_POCKET_ROOT)
  : path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

let fallbackHostdPkgUrl: string | null = null;
if (!existsSync(path.resolve(REPO_ROOT, "apps/hostd/node_modules"))) {
  try {
    const dotGit = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/hostd/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/hostd/node_modules"))) {
          fallbackHostdPkgUrl = pathToFileURL(mainPkg).href;
        }
      }
    }
  } catch {
    // Fall back to default resolution.
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (fallbackHostdPkgUrl && !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:")) {
        return nextResolve(specifier, { ...context, parentURL: fallbackHostdPkgUrl });
      }
      throw err;
    }
  },
});

const { ChunkedPutManager, HC_PUT_MAX_BYTES } = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/put.ts")).href
);
const { Host } = await import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/host.ts")).href);
const { CdpSession } = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/portal/cdpBrowser.ts")).href
);
const wsMod = await import("ws");
const WebSocketServer = wsMod.WebSocketServer;

interface Frame {
  type: string;
  [k: string]: unknown;
}

async function startMockCdpWsServer(): Promise<{
  wsUrl: string;
  sendEvent: (method: string, params: Record<string, unknown>) => void;
  close: () => Promise<void>;
}> {
  let activeWs: import("ws").WebSocket | null = null;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", r));

  wss.on("connection", (ws) => {
    activeWs = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as { id?: number; method: string; params?: Record<string, unknown> };
      let result: Record<string, unknown> = {};
      if (msg.method === "Browser.getVersion") {
        result = { userAgent: "HeadlessChrome/134.0.0.0" };
      } else if (msg.method === "Page.getNavigationHistory") {
        result = {
          currentIndex: 0,
          entries: [{ id: 1, url: "https://video.example.com/", title: "Home" }],
        };
      } else if (msg.method === "Runtime.evaluate") {
        result = { result: { value: "https://video.example.com/" } };
      }
      if (msg.id !== undefined) {
        ws.send(JSON.stringify({ id: msg.id, result }));
      }
    });
  });

  const addr = wss.address() as AddressInfo;
  return {
    wsUrl: `ws://127.0.0.1:${addr.port}`,
    sendEvent: (method, params) => {
      if (activeWs && activeWs.readyState === 1) {
        activeWs.send(JSON.stringify({ method, params }));
      }
    },
    close: async () => {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

function postRawHttp(url: string, body: Buffer): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: "POST", headers: { "Content-Length": String(body.byteLength) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("B-RT2-01: CdpSession must NOT disarm blank-frame suppression when a pre-commit old-page painted frame arrives while loading", async (t) => {
  const cdp = await startMockCdpWsServer();
  t.after(() => cdp.close());

  const session = new CdpSession("ptl-aib-rt2", "tgt-rt2", "https://video.example.com/", undefined, false, {
    width: 1920,
    height: 1080,
    dpr: 1,
  });
  const emitted: Array<{ seq: number; bytes: number }> = [];
  session.onFrame((f: { seq: number; rawBytes?: Uint8Array; data?: string }) => {
    const bytes = f.rawBytes ? f.rawBytes.byteLength : f.data ? Buffer.from(f.data, "base64").byteLength : 0;
    emitted.push({ seq: f.seq, bytes });
  });

  await session.connect(cdp.wsUrl, {
    skipInitialNavigate: true,
    fastOpen: true,
    viewport: { width: 1920, height: 1080, dpr: 1 },
  });
  t.after(() => {
    session.close();
  });

  // 1. Initial rich painted frame of Page A (180 KB JPEG -> 0.087 bpp, clearly painted).
  const paintedJpeg = Buffer.alloc(180_000, 0x42).toString("base64");
  const blankWhiteJpeg = Buffer.alloc(4_096, 0xff).toString("base64"); // 0.00197 bpp (< 0.014 blank threshold)

  cdp.sendEvent("Page.screencastFrame", {
    sessionId: 1,
    data: paintedJpeg,
    metadata: { deviceWidth: 1920, deviceHeight: 1080, pageScaleFactor: 1 },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(emitted.length, 1, "initial Page A painted frame should be emitted");

  // 2. Start interactive navigation to Page B (isLoading = true, transitionStartedAt = now).
  await session.navigateTo("https://video.example.com/watch/42", 15_000, { fastOpen: true });

  // 3. Real Chromium behavior during HTTP fetch BEFORE document commit:
  //    Compositor emits one more frame of the OLD painted page while `isLoading === true`.
  cdp.sendEvent("Page.screencastFrame", {
    sessionId: 2,
    data: paintedJpeg,
    metadata: { deviceWidth: 1920, deviceHeight: 1080, pageScaleFactor: 1 },
  });
  await new Promise((r) => setTimeout(r, 30));

  // 4. Document commits and Chromium paints a pure-white blank frame while `isLoading` is STILL true
  //    (before `Page.loadEventFired` / `Page.frameStoppedLoading`).
  cdp.sendEvent("Page.screencastFrame", {
    sessionId: 3,
    data: blankWhiteJpeg,
    metadata: { deviceWidth: 1920, deviceHeight: 1080, pageScaleFactor: 1 },
  });
  await new Promise((r) => setTimeout(r, 40));

  const leakedBlankFrames = emitted.filter((f) => f.bytes <= 10_000);
  assert.equal(
    leakedBlankFrames.length,
    0,
    `PURE-WHITE BLANK FRAME LEAKED after pre-commit old-page frame during navigation! ` +
      `suppressedBlankFrames=${session.suppressedBlankFrames}, leaked=${JSON.stringify(leakedBlankFrames)}`,
  );
  assert.ok(
    session.suppressedBlankFrames >= 1,
    `Expected blank white frame during loading to be suppressed, got suppressedBlankFrames=${session.suppressedBlankFrames}`,
  );
});

test("B-RT2-02a: ChunkedPutManager strict 8MB-1B / 8MB / 8MB+1B boundaries, path traversal sanitization, and 10x concurrent 9MB uploads", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hp-rt2-put-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const hcSeenSizes: number[] = [];
  const mgr = new ChunkedPutManager({
    filesDir: () => dir,
    putThroughHc: async (_localId: string, file: string) => {
      const sz = statSync(file).size;
      hcSeenSizes.push(sz);
      if (sz > HC_PUT_MAX_BYTES) {
        throw new Error('hc put failed: {"error":{"kind":"invalid_params","message":"at most 8 MB per put"}}');
      }
      return file;
    },
  });
  t.after(() => mgr.dispose());

  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    void mgr.handleHttpRequest(req, res).then((handled: boolean) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const port = (srv.address() as AddressInfo).port;

  // 1. Exact 8 MB - 1 B and exact 8 MB use hc.put; 8 MB + 1 B MUST bypass hc.put cleanly.
  const sizes = [HC_PUT_MAX_BYTES - 1, HC_PUT_MAX_BYTES, HC_PUT_MAX_BYTES + 1];
  for (const [idx, sz] of sizes.entries()) {
    const payload = Buffer.alloc(sz, 0x30 + idx);
    const { uploadId, directToken } = await mgr.begin({
      agentKey: "dev-local/hc:t1",
      source: "hc",
      localId: "t1",
      name: `../../../etc/passwd;rm -rf / clip #${idx}.mp4`,
      mime: "video/mp4",
      totalBytes: sz,
    });
    const putRes = await postRawHttp(`http://127.0.0.1:${port}/v1/direct-put/${directToken}`, payload);
    assert.equal(putRes.status, 200);
    const fin = await mgr.finish(uploadId);
    if (sz > HC_PUT_MAX_BYTES) {
      assert.ok(fin.path.startsWith(dir), `8MB+1B file must stay strictly inside filesDir, got ${fin.path}`);
      assert.ok(!fin.path.includes(".."), `sanitized path must not contain traversal: ${fin.path}`);
      assert.equal(statSync(fin.path).size, sz);
      const expectedSha = createHash("sha256").update(payload).digest("hex");
      const actualSha = createHash("sha256").update(readFileSync(fin.path)).digest("hex");
      assert.equal(actualSha, expectedSha, "8MB+1B uploaded file SHA-256 mismatch");
    }
  }
  assert.deepEqual(hcSeenSizes, [HC_PUT_MAX_BYTES - 1, HC_PUT_MAX_BYTES], "hc.put must only see <= 8 MB payloads");

  // 2. Hostd restart mid-upload: fresh manager rejects orphaned uploadId cleanly without hanging.
  const orphan = await mgr.begin({
    agentKey: "dev-local/hc:t1",
    source: "hc",
    localId: "t1",
    name: "mid-restart.mp4",
    mime: "video/mp4",
    totalBytes: 1024 * 1024,
  });
  const restarted = new ChunkedPutManager({
    filesDir: () => dir,
    putThroughHc: async () => "/unused",
  });
  t.after(() => restarted.dispose());
  await assert.rejects(
    () => restarted.writeChunk(orphan.uploadId, 0, Buffer.alloc(64).toString("base64")),
    /不存在|过期/,
    "restarted hostd must reject orphaned uploadId immediately",
  );
  await assert.rejects(
    () => restarted.finish(orphan.uploadId),
    /不存在|过期/,
    "restarted hostd must reject orphaned finish immediately",
  );

  // 3. Chaos stress: 10 concurrent 9 MB uploads over loopback HTTP must ALL succeed intact.
  const nineMb = Buffer.alloc(9 * 1024 * 1024, 0x5a);
  const nineSha = createHash("sha256").update(nineMb).digest("hex");
  const parallel = await Promise.all(
    Array.from({ length: 10 }, async (_, i) => {
      const { uploadId, directToken } = await mgr.begin({
        agentKey: "dev-local/hc:t1",
        source: "hc",
        localId: "t1",
        name: `concurrent-${i}.mp4`,
        mime: "video/mp4",
        totalBytes: nineMb.byteLength,
      });
      const r = await postRawHttp(`http://127.0.0.1:${port}/v1/direct-put/${directToken}`, nineMb);
      assert.equal(r.status, 200);
      return mgr.finish(uploadId);
    }),
  );
  const uniquePaths = new Set(parallel.map((p) => p.path));
  assert.equal(uniquePaths.size, 10, "10 concurrent uploads must produce 10 distinct files");
  for (const p of parallel) {
    assert.equal(statSync(p.path).size, nineMb.byteLength);
    assert.equal(createHash("sha256").update(readFileSync(p.path)).digest("hex"), nineSha);
  }
});

test("B-RT2-02b: Host terminal.put multi-file batch falls back cleanly when hc.put rejects the 2nd file with size-limit error", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hp-rt2-termput-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const logs: string[] = [];
  const h = new Host({
    config: { server: "http://127.0.0.1:1", token: "t", deviceId: "dev-local", name: "local-box" },
    filesDir: dir,
    uniflo: false,
    log: (m: string) => logs.push(m),
  });
  t.after(() => h.stop());

  const x = h as unknown as {
    agents: Array<Record<string, unknown>>;
    hc: { put: (localId: string, file: string) => Promise<string> };
    handleRpc: (f: Record<string, unknown>, reply: (out: Frame) => void) => Promise<void>;
  };
  x.agents = [{ key: "dev-local/hc:t1", localId: "t1", source: "hc", deviceId: "dev-local", status: "idle" }];
  let calls = 0;
  x.hc.put = async (_localId: string, file: string) => {
    calls += 1;
    if (calls === 2) {
      throw new Error('hc put failed: {"error":{"kind":"invalid_params","message":"at most 8 MB per put"}}');
    }
    return file;
  };

  let out: Frame | null = null;
  await x.handleRpc(
    {
      type: "rpc",
      id: "rt2-multi-1",
      from: "viewer-1",
      method: "terminal.put",
      params: {
        agent: "dev-local/hc:t1",
        files: [
          { name: "a.bin", mime: "application/octet-stream", data: Buffer.from("file-a").toString("base64") },
          { name: "b.bin", mime: "application/octet-stream", data: Buffer.from("file-b").toString("base64") },
        ],
      },
    },
    (f) => {
      out = f;
    },
  );

  assert.equal(out?.type, "rpc_result");
  assert.equal(out?.error, undefined, `unexpected error: ${JSON.stringify(out?.error)}`);
  const paths = (out?.result as { paths?: string[] } | undefined)?.paths ?? [];
  assert.equal(paths.length, 2, "fallback must preserve all 2 files in batch");
  assert.equal(readFileSync(paths[0]!, "utf8"), "file-a");
  assert.equal(readFileSync(paths[1]!, "utf8"), "file-b");
});
