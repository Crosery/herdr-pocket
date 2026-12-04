/**
 * Adversarial Red-Team Executable Failure Suite (Hostd — v0.2.88).
 *
 * ZERO static source-regex theater. Every test executes real `apps/hostd`
 * production runtime modules (`Host`, `UnifloAdapter`, `ChunkedPutManager`,
 * `CdpSession`, `CdpBrowserPool`) against real local HTTP/WebSocket fixtures
 * and reproduces verified live v0.2.87 production failures:
 *
 * - B-RT-01: Live Uniflo `session` stream false-rewind wipes ChatUI to ~30
 *            events on every new turn because `uniflo.ts` strips `usage` rows
 *            (`r.events.length < 40` while `r.more === true`), plus same-second
 *            >40-event burst false-rewind (`newestTs <= lastPageTailTs`), plus
 *            `session_replace` dropping `more`/`nextBefore`.
 * - B-RT-02: `ChunkedPutManager.finish()` and `Host` `terminal.put` crash 100%
 *            on files > 8 MB (8 MB + 1 B boundary & 160 MB streaming upload)
 *            by unconditionally forwarding to `hc put` (`at most 8 MB per put`).
 * - B-RT-03: `Host` local stdout/file log blindness — `Host.note()` only pushes
 *            into the relay ring buffer, so failed RPCs (`terminal.putFinish`),
 *            `ChunkedPutManager` put events, and slow RPCs (`>= 1000ms`) emit
 *            zero lines to the daemon `log` sink (`/tmp/herdr-pocket-hostd.log`).
 * - B-RT-04: `CdpSession` hardcodes `1280×820` initial viewport (`62%` fillRatio
 *            on 2293×1314 stage) instead of pre-sizing to requested viewport
 *            before first screencast, AND interactive `navigateTo` without
 *            fast-return blocks `browser.act` for seconds waiting on `load`.
 *
 * Paired ledger: `tests/bugs/hostd-redteam-v0288-bugs.md`.
 *
 * Run:
 *   node --test tests/bugs/hostd-redteam-v0288-bugs.test.ts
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

// Resolve workspace packages & shared node_modules cleanly in both main checkouts and clean git worktrees.
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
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
      if (
        fallbackHostdPkgUrl &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:")
      ) {
        return nextResolve(specifier, { ...context, parentURL: fallbackHostdPkgUrl });
      }
      throw err;
    }
  },
});

const { WebSocketServer } = await import("ws");
const { DIRECT_PUT_PREFIX } = await import("@herdr-pocket/protocol");
const { Host } = await import("../../apps/hostd/src/host.ts");
const { UnifloAdapter } = await import("../../apps/hostd/src/uniflo.ts");
const { ChunkedPutManager } = await import("../../apps/hostd/src/put.ts");
const { CdpSession } = await import("../../apps/hostd/src/portal/cdpBrowser.ts");

type Frame = { type: string; id?: string; event?: Record<string, unknown>; result?: unknown; error?: Record<string, unknown> };

async function waitUntil(label: string, cond: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

/**
 * Minimal hermetic Uniflo v1 HTTP + SSE server replicating real Uniflo payloads
 * (including `usage` rows stripped by `UnifloAdapter.events` and `next_before` cursors).
 */
async function startMockUnifloServer(sessionKey: string) {
  let pageEvents: Array<Record<string, unknown>> = [];
  let nextBefore: number | null = null;
  let pageReads = 0;
  let sseSeq = 0;
  const sseClients = new Set<ServerResponse>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/v1/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/v1/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/v1/sessions") {
      res.end(
        JSON.stringify([
          { key: sessionKey, harness: "antigravity", status: "work", updated_at: Date.now(), cwd: "/tmp/repo" },
        ]),
      );
      return;
    }
    if (
      url.pathname === `/v1/sessions/${encodeURIComponent(sessionKey)}/events` ||
      url.pathname === `/v1/sessions/${sessionKey}/events`
    ) {
      pageReads += 1;
      res.end(
        JSON.stringify({
          session: { key: sessionKey, harness: "antigravity", status: "work", updated_at: Date.now() },
          events: pageEvents,
          next_before: nextBefore,
        }),
      );
      return;
    }
    res.end("[]");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    base: `http://127.0.0.1:${port}`,
    setPage(events: Array<Record<string, unknown>>, cursor: number | null) {
      pageEvents = events;
      nextBefore = cursor;
    },
    reads: () => pageReads,
    sseCount: () => sseClients.size,
    pushSse(type: string, body: Record<string, unknown>) {
      sseSeq += 1;
      const chunk = `id: ${sseSeq}\nevent: ${type}\ndata: ${JSON.stringify({ type, seq: sseSeq, ...body })}\n\n`;
      for (const c of sseClients) c.write(chunk);
    },
    async close() {
      for (const c of sseClients) c.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Builds a realistic 40-raw-event Uniflo window where 10 rows are `usage` (stripped to 30 cleaned events). */
function buildRaw40Window(sessionKey: string, startStep: number, baseTs: number, sameTimestamp = false) {
  const raw: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 10; i += 1) {
    const step = startStep + i;
    const ts = sameTimestamp ? baseTs : baseTs + step * 1000;
    const pos = 19_000_000 + step * 1000;
    raw.push(
      { id: `s${step}:r`, session: sessionKey, ts, pos, kind: "reasoning", text: `Thinking step ${step}` },
      { id: `s${step}:c0`, session: sessionKey, ts, pos: pos + 10, kind: "tool_call", call_id: `s${step}:0`, name: "read_file", input: { Path: `/repo/file-${step}.ts` } },
      { id: `s${step}:u`, session: sessionKey, ts, pos: pos + 20, kind: "usage", input: 1000, output: 100, cache_read: 50000, model: "demo-model" },
      { id: `s${step}:res`, session: sessionKey, ts: sameTimestamp ? baseTs : ts + 200, pos: pos + 30, kind: "tool_result", call_id: `s${step}:0`, name: "read_file", output: "ok", is_error: false },
    );
  }
  assert.equal(raw.length, 40);
  return raw;
}

// ============================================================================
// B-RT-01: Live Uniflo session stream false-rewind wipes ChatUI to ~30 events
// ============================================================================

test("B-RT-01a: live Uniflo session stream must NOT emit false session_replace rewind when 40-raw window slides forward with usage stripped (r.events.length=30 < 40, more=true)", async (t) => {
  const S = "antigravity:rt-42c4eb6d-repro";
  const u = await startMockUnifloServer(S);
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "test-token", deviceId: "dev-local", name: "local-mac" },
    log: () => {},
  });
  h.uniflo = new UnifloAdapter(u.base);
  h.sessionPollLiveMs = 60_000;

  const x = h as unknown as {
    agents: unknown[];
    send: (f: Frame) => void;
    handleStreamSubscribe: (f: unknown) => Promise<void>;
    stopStream: (id: string) => void;
  };
  x.agents = [{ key: "dev-local/hc:t1", localId: "t1", source: "hc", deviceId: "dev-local", status: "working", sessionKey: S }];
  const sent: Frame[] = [];
  x.send = (f) => sent.push(f);

  t.after(async () => {
    h.stop();
    await u.close();
  });

  h.uniflo.start(() => {});
  await waitUntil("SSE connected", () => u.sseCount() === 1);
  u.pushSse("hello", { version: 1 });
  await waitUntil("uniflo live", () => h.uniflo.live);

  // Page 1: 40 raw Uniflo events (steps 9060..9069) -> 30 cleaned events, next_before != null (more=true)
  const baseTs = 1_796_366_000_000;
  u.setPage(buildRaw40Window(S, 9060, baseTs), 19_600_000);
  await x.handleStreamSubscribe({
    type: "stream_subscribe",
    id: "s-rt-01",
    from: "desktop",
    stream: "session",
    params: { agent: "dev-local/hc:t1" },
  });
  await waitUntil("initial page polled", () => u.reads() >= 1 && sent.some((f) => f.type === "stream_event" && f.event?.kind === "session"));

  // Now the agent advances by 2 steps (9062..9071): window slides forward by 8 raw events (6 cleaned).
  // Trigger an immediate page re-read via an oversized SSE assistant_message (same mechanism unifloLive uses).
  const readsBefore = u.reads();
  u.setPage(buildRaw40Window(S, 9062, baseTs), 19_602_000);
  u.pushSse("event", {
    event: { id: "s9071:oversize", session: S, ts: baseTs + 9071_200, pos: 19_000_000 + 9071_030, kind: "assistant_message", text: "x".repeat(300_000) },
  });
  await waitUntil("second page read", () => u.reads() > readsBefore);
  await new Promise((r) => setTimeout(r, 80));

  const replaces = sent.filter((f) => f.type === "stream_event" && f.event?.kind === "session_replace");
  assert.equal(
    replaces.length,
    0,
    `BUG REPRODUCED (B-RT-01a): Normal sliding 40-raw-event window with stripped usage rows (30 cleaned < 40, more=true) triggered ${replaces.length} false session_replace(reason=${String(replaces[0]?.event?.reason)}) wipe(s) truncating ChatUI to 30 events!`,
  );

  // Verify the newly slid-in tail events were forwarded incrementally instead
  const forwardedIds = new Set(
    sent
      .filter((f) => f.type === "stream_event" && f.event?.kind === "session")
      .map((f) => (f.event?.event as { id?: string } | undefined)?.id),
  );
  assert.ok(forwardedIds.has("s9070:r"), "new step s9070:r must be forwarded incrementally");
  assert.ok(forwardedIds.has("s9071:r"), "new step s9071:r must be forwarded incrementally");
});

test("B-RT-01b: same-second >40-event burst advancing monotonic pos must NOT trigger false rewind (newestTs <= lastPageTailTs trap)", async (t) => {
  const S = "antigravity:rt-burst-same-sec";
  const u = await startMockUnifloServer(S);
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "test-token", deviceId: "dev-local", name: "local-mac" },
    log: () => {},
  });
  h.uniflo = new UnifloAdapter(u.base);
  h.sessionPollLiveMs = 60_000;

  const x = h as unknown as {
    agents: unknown[];
    send: (f: Frame) => void;
    handleStreamSubscribe: (f: unknown) => Promise<void>;
  };
  x.agents = [{ key: "dev-local/hc:t2", localId: "t2", source: "hc", deviceId: "dev-local", status: "working", sessionKey: S }];
  const sent: Frame[] = [];
  x.send = (f) => sent.push(f);

  t.after(async () => {
    h.stop();
    await u.close();
  });

  h.uniflo.start(() => {});
  await waitUntil("SSE connected", () => u.sseCount() === 1);
  u.pushSse("hello", { version: 1 });
  await waitUntil("uniflo live", () => h.uniflo.live);

  // Page 1: 40 non-usage events all within the exact same timestamp `sameTs`
  const sameTs = 1_796_366_500_000;
  const mk40Clean = (offset: number) =>
    Array.from({ length: 40 }, (_, i) => ({
      id: `burst-${offset + i}`,
      session: S,
      ts: sameTs,
      pos: 20_000_000 + (offset + i) * 100,
      kind: "assistant_message",
      text: `msg ${offset + i}`,
    }));

  u.setPage(mk40Clean(0), 19_999_000);
  await x.handleStreamSubscribe({
    type: "stream_subscribe",
    id: "s-rt-01b",
    from: "desktop",
    stream: "session",
    params: { agent: "dev-local/hc:t2" },
  });
  await waitUntil("initial 40 loaded", () => u.reads() >= 1 && sent.some((f) => f.type === "stream_event" && f.event?.kind === "session"));

  // Disjoint >40-event burst still at the exact same second `sameTs`, but strictly advancing `pos`!
  const readsBefore = u.reads();
  u.setPage(mk40Clean(50), 20_004_900);
  u.pushSse("event", {
    event: { id: "burst-89", session: S, ts: sameTs, pos: 20_008_900, kind: "assistant_message", text: "y".repeat(300_000) },
  });
  await waitUntil("burst page read", () => u.reads() > readsBefore);
  await new Promise((r) => setTimeout(r, 80));

  const replaces = sent.filter((f) => f.type === "stream_event" && f.event?.kind === "session_replace");
  assert.equal(
    replaces.length,
    0,
    `BUG REPRODUCED (B-RT-01b): Same-second >40-event burst with advancing pos falsely triggered session_replace(reason=${String(replaces[0]?.event?.reason)}) because newestTs <= lastPageTailTs!`,
  );
});

test("B-RT-01c: genuine rewind when older history exists must preserve pagination metadata (more & nextBefore) in session_replace", async (t) => {
  const S = "antigravity:rt-real-rewind";
  const u = await startMockUnifloServer(S);
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "test-token", deviceId: "dev-local", name: "local-mac" },
    log: () => {},
  });
  h.uniflo = new UnifloAdapter(u.base);
  h.sessionPollLiveMs = 60_000;

  const x = h as unknown as {
    agents: unknown[];
    send: (f: Frame) => void;
    handleStreamSubscribe: (f: unknown) => Promise<void>;
  };
  x.agents = [{ key: "dev-local/hc:t3", localId: "t3", source: "hc", deviceId: "dev-local", status: "working", sessionKey: S }];
  const sent: Frame[] = [];
  x.send = (f) => sent.push(f);

  t.after(async () => {
    h.stop();
    await u.close();
  });

  h.uniflo.start(() => {});
  await waitUntil("SSE connected", () => u.sseCount() === 1);
  u.pushSse("hello", { version: 1 });
  await waitUntil("uniflo live", () => h.uniflo.live);

  const baseTs = 1_796_366_600_000;
  const page1 = Array.from({ length: 40 }, (_, i) => ({
    id: `rw-${i}`,
    session: S,
    ts: baseTs + i * 1000,
    pos: 30_000_000 + i * 100,
    kind: "assistant_message",
    text: `turn ${i}`,
  }));
  u.setPage(page1, 29_900_000);
  await x.handleStreamSubscribe({
    type: "stream_subscribe",
    id: "s-rt-01c",
    from: "desktop",
    stream: "session",
    params: { agent: "dev-local/hc:t3" },
  });
  await waitUntil("initial loaded", () => u.reads() >= 1 && sent.some((f) => f.type === "stream_event" && f.event?.kind === "session"));

  // Genuine rewind: last 5 events (rw-35..rw-39) truncated away; rw-0..rw-34 remain, still with older history before cursor 29_900_000.
  const readsBefore = u.reads();
  u.setPage(page1.slice(0, 35), 29_900_000);
  u.pushSse("event", {
    event: { id: "rw-34", session: S, ts: baseTs + 34_000, pos: 30_003_400, kind: "assistant_message", text: "z".repeat(300_000) },
  });
  await waitUntil("rewind page read", () => u.reads() > readsBefore);
  await new Promise((r) => setTimeout(r, 80));

  const rep = sent.find((f) => f.type === "stream_event" && f.event?.kind === "session_replace");
  assert.ok(rep, "genuine tail truncation should emit session_replace");
  assert.equal(
    rep.event?.more,
    true,
    `BUG REPRODUCED (B-RT-01c): session_replace dropped pagination metadata (more=${String(rep.event?.more)}, nextBefore=${String(rep.event?.nextBefore)}), permanently disabling scroll-up history & autoFill!`,
  );
  assert.equal(rep.event?.nextBefore, "29900000", "session_replace must carry nextBefore cursor");
});

// ============================================================================
// B-RT-02: >8 MB (8MB+1B & 160 MB) ChunkedPutManager & terminal.put crash
// ============================================================================

async function streamUploadHttp(
  mgr: InstanceType<typeof ChunkedPutManager>,
  directToken: string,
  totalBytes: number,
  chunkSize = 1024 * 1024,
): Promise<{ status: number; body: string; sha256: string }> {
  const server = createServer((req, res) => {
    void mgr.handleHttpRequest(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end("not handled");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const hash = createHash("sha256");

  try {
    return await new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: `${DIRECT_PUT_PREFIX}/${encodeURIComponent(directToken)}`,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
              sha256: hash.digest("hex"),
            }),
          );
        },
      );
      req.on("error", reject);

      // Deterministic non-zero chunk buffer (fast to stream 160 MB in ~150ms without RAM spike)
      const pattern = Buffer.alloc(chunkSize);
      for (let i = 0; i < pattern.length; i += 1) {
        pattern[i] = (i * 31 + 17) & 0xff;
      }

      let remaining = totalBytes;
      const pump = () => {
        while (remaining > 0) {
          const n = Math.min(remaining, pattern.length);
          const slice = n === pattern.length ? pattern : pattern.subarray(0, n);
          hash.update(slice);
          remaining -= n;
          if (!req.write(slice)) {
            req.once("drain", pump);
            return;
          }
        }
        req.end();
      };
      pump();
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("B-RT-02a: ChunkedPutManager.finish() must succeed at 8 MB + 1 byte for hc agents without crashing on hc put 8 MB limit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hp-rt-put-8mb-"));
  const filesDir = join(dir, "files");
  let hcPutCalled = false;
  const HC_LIMIT = 8 * 1024 * 1024;

  const mgr = new ChunkedPutManager({
    filesDir: () => filesDir,
    putThroughHc: async (_localId: string, filePath: string) => {
      hcPutCalled = true;
      const sz = statSync(filePath).size;
      if (sz > HC_LIMIT) {
        throw new Error('hc put failed: {"error":{"hint":"see `hc schema`","kind":"invalid_params","message":"at most 8 MB per put"}}');
      }
      return filePath;
    },
  });
  t.after(() => {
    mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const payloadBytes = HC_LIMIT + 1;
  const started = await mgr.begin({
    agentKey: "dev-local/hc:t1",
    source: "hc",
    localId: "t1",
    name: "boundary-8mb-plus-1.mp4",
    mime: "video/mp4",
    totalBytes: payloadBytes,
  });

  const httpRes = await streamUploadHttp(mgr, started.directToken, payloadBytes);
  assert.equal(httpRes.status, 200, `direct-put HTTP failed: ${httpRes.body}`);

  const fin = await mgr.finish(started.uploadId);
  assert.ok(existsSync(fin.path), `finished file must exist on disk: ${fin.path}`);
  assert.equal(statSync(fin.path).size, payloadBytes, "finished file byte length must match exact 8MB+1B upload");
  const diskHash = createHash("sha256").update(readFileSync(fin.path)).digest("hex");
  assert.equal(diskHash, httpRes.sha256, "finished file SHA-256 must match uploaded stream");
  assert.equal(hcPutCalled, false, "files > 8 MB should route directly to putLocal without wasting an hc put failure roundtrip");
});

test("B-RT-02b: ChunkedPutManager.finish() must succeed for a 160 MB recording (exact reproduction of 159.3 MB user crash)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hp-rt-put-160mb-"));
  const filesDir = join(dir, "files");
  const HC_LIMIT = 8 * 1024 * 1024;

  const mgr = new ChunkedPutManager({
    filesDir: () => filesDir,
    putThroughHc: async (_localId: string, filePath: string) => {
      if (statSync(filePath).size > HC_LIMIT) {
        throw new Error('hc put failed: {"error":{"hint":"see `hc schema`","kind":"invalid_params","message":"at most 8 MB per put"}}');
      }
      return filePath;
    },
  });
  t.after(() => {
    mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const payloadBytes = 160 * 1024 * 1024; // 160 MB
  const started = await mgr.begin({
    agentKey: "dev-local/hc:t1",
    source: "hc",
    localId: "t1",
    name: "screen-recording-160mb.mp4",
    mime: "video/mp4",
    totalBytes: payloadBytes,
  });

  const httpRes = await streamUploadHttp(mgr, started.directToken, payloadBytes, 2 * 1024 * 1024);
  assert.equal(httpRes.status, 200, `160 MB direct-put HTTP failed: ${httpRes.body}`);

  const fin = await mgr.finish(started.uploadId);
  assert.ok(existsSync(fin.path), `160 MB finished file must exist on disk: ${fin.path}`);
  assert.equal(statSync(fin.path).size, payloadBytes, "160 MB finished file size must match exact streamed byte count");
});

test("B-RT-02c: Host terminal.put RPC must fall back to local filesDir when hc put rejects size limit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hp-rt-termput-"));
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "test-token", deviceId: "dev-local", name: "local-mac" },
    log: () => {},
  });
  h.filesDir = join(dir, "files");
  const x = h as unknown as {
    agents: unknown[];
    hc: { put: (localId: string, file: string) => Promise<string> };
    handleRpc: (f: Record<string, unknown>, reply: (out: Frame) => void) => Promise<void>;
  };
  x.agents = [{ key: "dev-local/hc:t1", localId: "t1", source: "hc", deviceId: "dev-local", status: "idle" }];
  x.hc.put = async () => {
    throw new Error('hc put failed: {"error":{"kind":"invalid_params","message":"at most 8 MB per put"}}');
  };
  t.after(() => {
    h.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const replies: Frame[] = [];
  const mp4Bytes = Buffer.from("00000018667479706d703432", "hex");
  await x.handleRpc(
    {
      type: "rpc",
      id: "rpc-put-1",
      from: "desktop",
      method: "terminal.put",
      params: {
        agent: "dev-local/hc:t1",
        files: [{ name: "clip.mp4", mime: "video/mp4", data: mp4Bytes.toString("base64") }],
      },
    },
    (f) => replies.push(f),
  );

  assert.equal(replies.length, 1);
  assert.equal(
    replies[0]?.error,
    undefined,
    `BUG REPRODUCED (B-RT-02c): terminal.put crashed instead of falling back to putLocal: ${JSON.stringify(replies[0]?.error)}`,
  );
  const paths = (replies[0]?.result as { paths?: string[] } | undefined)?.paths ?? [];
  assert.equal(paths.length, 1);
  assert.ok(existsSync(paths[0]!), "fallback file path must exist on disk");
});

// ============================================================================
// B-RT-03: Hostd stdout/file log blindness (failed RPCs, puts, slow RPCs)
// ============================================================================

test("B-RT-03: Host must emit structured diagnostics to its daemon log sink on failed RPCs, slow RPCs, and file puts (not silently hide them in relay ring)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hp-rt-log-"));
  const daemonLogLines: string[] = [];
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "test-token", deviceId: "dev-local", name: "local-mac" },
    log: (line: string) => daemonLogLines.push(line),
  });
  h.filesDir = join(dir, "files");

  const x = h as unknown as {
    agents: unknown[];
    handlers: Record<string, (p: unknown, from: string) => Promise<unknown>>;
    handleRpc: (f: Record<string, unknown>, reply: (out: Frame) => void) => Promise<void>;
  };
  x.agents = [{ key: "dev-local/hc:t1", localId: "t1", source: "hc", deviceId: "dev-local", status: "idle" }];

  t.after(() => {
    h.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const replies: Frame[] = [];

  // 1. Failing terminal.putFinish (simulating upload failure)
  await x.handleRpc(
    { type: "rpc", id: "r-fail", from: "desktop", method: "terminal.putFinish", params: { uploadId: "missing-upload-id" } },
    (f) => replies.push(f),
  );
  assert.ok(replies[0]?.error, "missing uploadId should return RPC error");

  // 2. ChunkedPutManager direct-put HTTP failure (404 invalid token)
  const mgr = h.chunkedPut;
  const server = createServer((req, res) => {
    void mgr.handleHttpRequest(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "POST", path: `${DIRECT_PUT_PREFIX}/bad-token` }, (res) => {
      res.resume();
      res.on("end", () => resolve());
    });
    req.end("hello");
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));

  // 3. Slow RPC (>= 1000ms)
  const origHandler = x.handlers["browser.status"];
  x.handlers["browser.status"] = async () => {
    await new Promise((r) => setTimeout(r, 1050));
    return { enabled: true, spaces: [] };
  };
  try {
    await x.handleRpc(
      { type: "rpc", id: "r-slow", from: "desktop", method: "browser.status", params: {} },
      (f) => replies.push(f),
    );
  } finally {
    x.handlers["browser.status"] = origHandler!;
  }

  const joined = daemonLogLines.join("\n");
  assert.match(
    joined,
    /terminal\.putFinish/,
    `BUG REPRODUCED (B-RT-03): Failed terminal.putFinish RPC emitted ZERO lines to hostd daemon log! Captured lines (${daemonLogLines.length}): ${joined || "<empty>"}`,
  );
  assert.match(
    joined,
    /browser\.status.*1\d{3}ms|slow|10\d\dms/i,
    `BUG REPRODUCED (B-RT-03): Slow 1050ms RPC emitted ZERO lines to hostd daemon log! Captured lines (${daemonLogLines.length}): ${joined || "<empty>"}`,
  );
});

// ============================================================================
// B-RT-04: CDP initial 1280x820 viewport jump & slow blocking navigateTo
// ============================================================================

test("B-RT-04a: CdpSession.open() must apply caller-supplied initial viewport (2293x1314) BEFORE first Page.startScreencast instead of hardcoding 1280x820", async (t) => {
  const cdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const port = (wss.address() as AddressInfo).port;

  wss.on("connection", (ws: any) => {
    ws.on("message", (raw: Buffer) => {
      const msg = JSON.parse(raw.toString("utf8")) as { id: number; method: string; params?: Record<string, unknown> };
      cdpCalls.push({ method: msg.method, params: msg.params ?? {} });
      if (msg.method === "Browser.getVersion") {
        ws.send(JSON.stringify({ id: msg.id, result: { product: "Chrome/134.0.0.0", userAgent: "HeadlessChrome/134.0.0.0" } }));
      } else {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
  });

  t.after(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  const session = new CdpSession("ai-browser:rt-vp", "tgt-1", "about:blank");
  // Register an active viewer so Page.startScreencast starts during connect()
  session.onFrame(() => {});

  t.after(() => session.close());

  await (session.connect as (wsUrl: string, opts?: Record<string, unknown>) => Promise<void>)(
    `ws://127.0.0.1:${port}`,
    {
      skipInitialNavigate: true,
      initialViewport: { width: 2293, height: 1314, dpr: 1 },
      viewport: { width: 2293, height: 1314, dpr: 1 },
      viewportW: 2293,
      viewportH: 1314,
      dpr: 1,
    },
  );

  const metricsIdx = cdpCalls.findIndex((c) => c.method === "Emulation.setDeviceMetricsOverride");
  const screencastIdx = cdpCalls.findIndex((c) => c.method === "Page.startScreencast");
  assert.ok(metricsIdx >= 0, "Emulation.setDeviceMetricsOverride must be called during connect()");
  assert.ok(screencastIdx > metricsIdx, "Emulation.setDeviceMetricsOverride must precede Page.startScreencast");

  const metrics = cdpCalls[metricsIdx]!.params;
  assert.equal(
    metrics.width,
    2293,
    `BUG REPRODUCED (B-RT-04a): CdpSession ignored caller stage dimensions and hardcoded ${String(metrics.width)}x${String(metrics.height)} (causes 62% fillRatio jump on 2293x1314 stage)!`,
  );
  assert.equal(metrics.height, 1314);
});

test("B-RT-04b: CdpSession interactive reload(fastOpen=true) must NOT stall 2+ seconds waiting on loadEventFired", async (t) => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const port = (wss.address() as AddressInfo).port;

  // Mock CDP server that answers Page.navigate / Page.reload quickly but NEVER emits Page.loadEventFired (simulating slow/ad-heavy site like Bilibili)
  wss.on("connection", (ws: any) => {
    ws.on("message", (raw: Buffer) => {
      const msg = JSON.parse(raw.toString("utf8")) as { id: number; method: string };
      if (msg.method === "Browser.getVersion") {
        ws.send(JSON.stringify({ id: msg.id, result: { product: "Chrome/134.0.0.0", userAgent: "HeadlessChrome/134.0.0.0" } }));
      } else if (msg.method === "Page.getNavigationHistory") {
        ws.send(JSON.stringify({ id: msg.id, result: { currentIndex: 0, entries: [{ id: 1, url: "https://example.com", title: "Example" }] } }));
      } else if (msg.method === "Page.captureScreenshot") {
        ws.send(JSON.stringify({ id: msg.id, result: { data: "" } }));
      } else {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
  });

  t.after(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  const session = new CdpSession("ai-browser:rt-nav", "tgt-2", "https://example.com");
  t.after(() => session.close());

  await session.connect(`ws://127.0.0.1:${port}`, { skipInitialNavigate: true });

  // Interactive reload should also support fast non-blocking return (currently reload() has no fastOpen and blocks up to 10s!)
  const t0 = Date.now();
  await (session.reload as (timeoutMs?: number, opts?: { fastOpen?: boolean }) => Promise<unknown>)(1_200, { fastOpen: true });
  const elapsedMs = Date.now() - t0;
  assert.ok(
    elapsedMs < 500,
    `BUG REPRODUCED (B-RT-04b): CdpSession.reload({ fastOpen: true }) blocked for ${elapsedMs}ms waiting on loadEventFired (live telemetry hit 3,307ms on browser.act)!`,
  );
});
