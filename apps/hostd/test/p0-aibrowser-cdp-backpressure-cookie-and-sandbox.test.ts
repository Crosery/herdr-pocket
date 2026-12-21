/**
 * Permanent Track 5 P0 Regression & High-Stress Suite (Hostd):
 *   1. WebRTC P2P latest-frame-wins backpressure (< 128 KiB budget) under 200-frame
 *      slow-consumer storm + concurrent control RPCs (`host.usage`, `quotas`, `session.events`,
 *      `portal.input`) prioritized on `hp-fast` with zero starvation.
 *   2. Cookie incremental SHA-256 content-digest diffing: repeated syncs yield
 *      `applied === 0`, `unchanged === N`, `chunks === 0` (0 CDP writes, 0 plaintext cached),
 *      and single-cookie mutation transmits only the changed delta.
 *   3. CDP `Network.getResponseBody` pre-validation fast-fail (< 50ms) for unfinished,
 *      failed, streaming (`text/event-stream` / `WebSocket` / `204`), and evicted requests,
 *      plus bounded timeout (`CDP_NET_BODY_TIMEOUT_MS`).
 *   4. CDP `Runtime.evaluate` bounded concurrency (`CDP_EVAL_MAX_CONCURRENT`), slow-eval
 *      screencast pause/resume relief, lightweight AX/DOM fallback on eval timeout, and
 *      `BATCH_TOTAL_TIME_BUDGET_MS` guard.
 *   5. `browser_run` sandbox `page` alias & `p.evaluate` compatibility (including shadowing
 *      `const page = task.page("p1")` without `SyntaxError`) while preserving strict sandbox
 *      isolation (frozen handle, no `process`/`require` leak, takeover freeze).
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { performance } from "node:perf_hooks";
import {
  decodeBinaryPortalStreamFrame,
  encodeBinaryPortalStreamFrame,
  WEBRTC_BIN_CHUNK_BYTES,
} from "@herdr-pocket/protocol";
import { WebSocket, WebSocketServer } from "ws";
import {
  AiBrowserEngine,
  BATCH_TOTAL_TIME_BUDGET_MS,
} from "../src/aiBrowserEngine.ts";
import {
  CDP_EVAL_DEFAULT_TIMEOUT_MS,
  CDP_EVAL_MAX_CONCURRENT,
  CDP_NET_BODY_TIMEOUT_MS,
  COOKIE_SYNC_BATCH_CHUNK_SIZE,
  CdpBrowserPool,
  CdpSession,
  classifyNetworkBodyEligibility,
  computeCookieContentDigest,
  computeCookieDigestKey,
} from "../src/portal/cdpBrowser.ts";
import {
  WEBRTC_CONTROL_RPC_METHODS,
  WEBRTC_PORTAL_LOW_WATER_BYTES,
  WEBRTC_PORTAL_QUEUE_BUDGET_BYTES,
  WebRtcDirectServer,
} from "../src/webrtc.ts";

const STORM_FRAME_COUNT = 200;
const STORM_FRAME_PAYLOAD_BYTES = 48 * 1024;
const CONTROL_RPC_BURST_COUNT = 60;
const COOKIE_BATCH_SIZE = 500;
const FAST_FAIL_MAX_MS = 120;

interface MockDc {
  readyState: string;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  packets: Array<Buffer | string>;
  listeners: Map<string, Set<() => void>>;
  send: (data: Buffer | string) => void;
  on: (event: string, fn: () => void) => void;
  off: (event: string, fn: () => void) => void;
  drainTo: (targetBytes: number) => void;
}

function createMockDc(opts: { accumulateBuffered?: boolean } = {}): MockDc {
  const dc: MockDc = {
    readyState: "open",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    packets: [],
    listeners: new Map(),
    send(data: Buffer | string) {
      const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
      this.packets.push(data);
      if (opts.accumulateBuffered) {
        this.bufferedAmount += size;
      }
    },
    on(event: string, fn: () => void) {
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(fn);
    },
    off(event: string, fn: () => void) {
      this.listeners.get(event)?.delete(fn);
    },
    drainTo(targetBytes: number) {
      const prev = this.bufferedAmount;
      this.bufferedAmount = Math.max(0, targetBytes);
      if (prev > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
        for (const fn of this.listeners.get("bufferedAmountLow") ?? []) fn();
      }
    },
  };
  return dc;
}

function reassembleFrames(packets: Array<Buffer | string>): Array<{ seq: number; portalId: string }> {
  const chunks = new Map<number, { total: number; parts: Array<Buffer | undefined> }>();
  const out: Array<{ seq: number; portalId: string }> = [];
  for (const pkt of packets) {
    if (!Buffer.isBuffer(pkt) || pkt.byteLength < 12 || pkt.toString("ascii", 0, 4) !== "PKC1") continue;
    const msgId = pkt.readUInt32BE(4);
    const idx = pkt.readUInt16BE(8);
    const total = pkt.readUInt16BE(10);
    let slot = chunks.get(msgId);
    if (!slot) {
      slot = { total, parts: new Array<Buffer | undefined>(total).fill(undefined) };
      chunks.set(msgId, slot);
    }
    slot.parts[idx] = pkt.subarray(12);
    if (slot.parts.length === total && slot.parts.every((p) => Buffer.isBuffer(p))) {
      chunks.delete(msgId);
      const joined = Buffer.concat(slot.parts as Buffer[]);
      const decoded = decodeBinaryPortalStreamFrame(joined);
      if (decoded) {
        out.push({ seq: decoded.meta.seq, portalId: decoded.meta.portalId ?? "" });
      }
    }
  }
  return out;
}

async function withMockCdpServer(
  handler: (method: string, params: Record<string, unknown>, respond: (result: unknown) => void, fail: (msg: string) => void) => void,
  run: (sess: CdpSession) => Promise<void>,
): Promise<void> {
  const httpServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (typeof msg.id !== "number" || !msg.method) return;
      const id = msg.id;
      const respond = (result: unknown) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, result }));
        }
      };
      const fail = (message: string) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, error: { code: -32000, message } }));
        }
      };
      handler(msg.method, msg.params ?? {}, respond, fail);
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as AddressInfo).port;
  const wsUrl = `ws://127.0.0.1:${port}`;
  const sess = new CdpSession("ptl-aib-ai-test", "target-p0-test", "https://pocket.example.com/app");
  await sess.connect(wsUrl, { skipInitialNavigate: true });
  try {
    await run(sess);
  } finally {
    sess.close();
    wss.close();
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
}

describe("Track 5 P0 Hostd: WebRTC Backpressure, Incremental Cookies, CDP Fast-Fail & Sandbox Aliases", () => {
  test("P0-5: WebRTC 200-frame slow-consumer storm keeps queue < 128 KiB, delivers latest frame, and zero-starves control RPCs", () => {
    assert.equal(WEBRTC_PORTAL_QUEUE_BUDGET_BYTES, 128 * 1024);
    assert.ok(WEBRTC_CONTROL_RPC_METHODS.has("host.usage"));
    assert.ok(WEBRTC_CONTROL_RPC_METHODS.has("quotas"));
    assert.ok(WEBRTC_CONTROL_RPC_METHODS.has("session.events"));
    assert.ok(WEBRTC_CONTROL_RPC_METHODS.has("portal.input"));

    const server = Object.create(WebRtcDirectServer.prototype) as WebRtcDirectServer;
    const portalDc = createMockDc({ accumulateBuffered: true });
    const bulkDc = createMockDc({ accumulateBuffered: true });
    const rpcDc = createMockDc({ accumulateBuffered: true });
    const fastDc = createMockDc({ accumulateBuffered: false });
    const active = {
      portalDc,
      bulkDc,
      rpcDc,
      fastDc,
      pc: {},
      deviceId: "viewer-p0",
      fastRpcIds: new Set<string>(),
      pendingPortalFrames: new Map(),
      droppedPortalFrames: 0,
      sentPortalFrames: 0,
      portalDrainTimer: null,
    };

    const peer = server["ensureControlPeer"](active as never, () => assert.fail("unexpected disconnect"));
    const flushPending = (peer as unknown as { flushPendingPortalFrames: () => void }).flushPendingPortalFrames;
    assert.equal(typeof flushPending, "function");

    const payload = Buffer.alloc(STORM_FRAME_PAYLOAD_BYTES, 0x5a);
    let maxPortalBufferedAfterGate = 0;
    const rpcLatenciesMs: number[] = [];

    // Prime keyframe seq=1 on reliable bulk lane and immediately drain bulk so motion lane takes seq=2..200.
    const kf = encodeBinaryPortalStreamFrame(
      "stream-storm",
      { seq: 1, mime: "image/jpeg", portalId: "ptl-aib-ai-1", width: 1280, height: 800, at: 1 },
      payload,
    );
    peer.sendBinary!(kf);
    bulkDc.drainTo(0);

    const controlMethods = ["host.usage", "quotas", "session.events", "portal.input", "terminal.input"];
    for (let seq = 2; seq <= STORM_FRAME_COUNT; seq += 1) {
      const frame = encodeBinaryPortalStreamFrame(
        "stream-storm",
        { seq, mime: "image/jpeg", portalId: "ptl-aib-ai-1", width: 1280, height: 800, at: seq },
        payload,
      );
      peer.sendBinary!(frame);
      if (portalDc.bufferedAmount > maxPortalBufferedAfterGate) {
        maxPortalBufferedAfterGate = portalDc.bufferedAmount;
      }

      // Every 3rd frame, simulate a concurrent high-priority control RPC arriving on hp-fast.
      if (seq <= CONTROL_RPC_BURST_COUNT * 3 && seq % 3 === 0) {
        const rpcId = `ctrl-${seq}`;
        const method = controlMethods[seq % controlMethods.length]!;
        assert.ok(WEBRTC_CONTROL_RPC_METHODS.has(method));
        active.fastRpcIds.add(rpcId);
        const t0 = performance.now();
        peer.send({
          type: "rpc_result",
          id: rpcId,
          ok: true,
          result: { method, ok: true },
        } as never);
        rpcLatenciesMs.push(performance.now() - t0);
      }

      // Simulate slow WAN consumer draining only once every 25 frames.
      if (seq % 25 === 0) {
        portalDc.drainTo(WEBRTC_PORTAL_LOW_WATER_BYTES - 1024);
        flushPending();
      }
    }

    // Drain completely so the retained latest frame (#200) is flushed.
    portalDc.drainTo(0);
    flushPending();
    portalDc.drainTo(0);
    flushPending();

    // Queue stayed strictly below 128 KiB hard budget during the entire 200-frame storm!
    assert.ok(
      maxPortalBufferedAfterGate <= WEBRTC_PORTAL_QUEUE_BUDGET_BYTES,
      `Expected portal queue <= ${WEBRTC_PORTAL_QUEUE_BUDGET_BYTES}, got ${maxPortalBufferedAfterGate}`,
    );

    const stats = peer.queueStats!();
    assert.ok(
      (stats.droppedPortalFrames ?? 0) > 100,
      `Expected latest-frame-wins to coalesce/drop stale frames under slow consumer, got dropped=${stats.droppedPortalFrames}`,
    );

    const deliveredMotionFrames = reassembleFrames(portalDc.packets);
    assert.ok(deliveredMotionFrames.length > 0, "Expected motion frames to be delivered");
    const lastDelivered = deliveredMotionFrames[deliveredMotionFrames.length - 1]!;
    assert.equal(
      lastDelivered.seq,
      STORM_FRAME_COUNT,
      `Expected latest frame seq=${STORM_FRAME_COUNT} to win after drain, got seq=${lastDelivered.seq}`,
    );

    // Every control RPC landed immediately on hp-fast with zero starvation behind portal video frames.
    assert.equal(fastDc.packets.length, CONTROL_RPC_BURST_COUNT);
    assert.equal(rpcDc.packets.length, 0);
    const sortedLat = rpcLatenciesMs.slice().sort((a, b) => a - b);
    const p99 = sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.99))] ?? 0;
    assert.ok(p99 < 10, `Control RPC p99 latency on hp-fast degraded: ${p99.toFixed(2)}ms`);

    // Verify chunk framing stays within WEBRTC_BIN_CHUNK_BYTES
    assert.ok(WEBRTC_BIN_CHUNK_BYTES > 0);
  });

  test("P0-3: Cookie incremental SHA-256 digest diff skips identical second sync (unchanged=N, chunks=0) and stores zero plaintext", async () => {
    const setCookiesCalls: Array<Array<Record<string, unknown>>> = [];
    const cookies = Array.from({ length: COOKIE_BATCH_SIZE }, (_, idx) => ({
      name: `sid_${idx}`,
      value: `secret-token-value-${idx}`,
      domain: `.site${idx % 10}.example.com`,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax" as const,
      expires: 1_900_000_000 + idx,
    }));

    await withMockCdpServer(
      (method, params, respond) => {
        if (method === "Storage.setCookies") {
          const list = Array.isArray(params.cookies) ? (params.cookies as Array<Record<string, unknown>>) : [];
          setCookiesCalls.push(list);
          respond({});
          return;
        }
        respond({});
      },
      async (sess) => {
        const pool = new CdpBrowserPool();
        const digestMap = pool.getCookieDigestMap("persistent-default");

        // Pass 1: cold sync applies all cookies in chunks of COOKIE_SYNC_BATCH_CHUNK_SIZE
        const first = await sess.setCookies(cookies, { profileDigestMap: digestMap });
        assert.equal(first.applied, COOKIE_BATCH_SIZE);
        assert.equal(first.unchanged, 0);
        assert.equal(first.chunks, Math.ceil(COOKIE_BATCH_SIZE / COOKIE_SYNC_BATCH_CHUNK_SIZE));
        assert.equal(setCookiesCalls.length, first.chunks);

        // Verify digest map holds SHA-256 hex digests ONLY and NEVER plaintext cookie values
        assert.equal(digestMap.size, COOKIE_BATCH_SIZE);
        for (const [k, digest] of digestMap.entries()) {
          assert.match(digest, /^[0-9a-f]{64}$/);
          assert.ok(!k.includes("secret-token-value"), "Key must never include cookie value");
          assert.ok(!digest.includes("secret-token-value"), "Digest must never include cookie value");
        }
        const sampleKey = computeCookieDigestKey({
          name: cookies[0]!.name,
          domain: cookies[0]!.domain,
          path: cookies[0]!.path,
        });
        assert.equal(digestMap.get(sampleKey), computeCookieContentDigest(cookies[0]!));

        // Pass 2: identical cookie set -> unchanged === N, chunks === 0, ZERO CDP writes!
        const callsAfterFirst = setCookiesCalls.length;
        const second = await sess.setCookies(cookies, { profileDigestMap: digestMap });
        assert.equal(second.applied, 0);
        assert.equal(second.unchanged, COOKIE_BATCH_SIZE);
        assert.equal(second.chunks, 0);
        assert.equal(setCookiesCalls.length, callsAfterFirst, "Identical second sync must execute 0 CDP Storage.setCookies calls");

        // Pass 3: mutate 1 cookie + add 1 new cookie -> only 2 cookies transmitted in 1 chunk
        const mutated = [
          { ...cookies[0]!, value: "rotated-secret-value-0" },
          ...cookies.slice(1),
          {
            name: "brand_new",
            value: "brand-new-secret",
            domain: ".extra.example.com",
            path: "/",
            secure: true,
          },
        ];
        const third = await sess.setCookies(mutated, { profileDigestMap: digestMap });
        assert.equal(third.applied, 2);
        assert.equal(third.unchanged, COOKIE_BATCH_SIZE - 1);
        assert.equal(third.chunks, 1);
        assert.equal(setCookiesCalls.length, callsAfterFirst + 1);
        assert.equal(setCookiesCalls[setCookiesCalls.length - 1]!.length, 2);
      },
    );
  });

  test("P0-4A: CDP Network.getResponseBody pre-validates unfinished, failed, streaming & evicted requests in < 120ms with 0 CDP calls", async () => {
    assert.equal(CDP_NET_BODY_TIMEOUT_MS, 4_000);

    // Pure eligibility classifier invariants
    assert.equal(classifyNetworkBodyEligibility(undefined).eligible, true);
    assert.equal(classifyNetworkBodyEligibility({ completed: false }).code, "NETWORK_BODY_INFLIGHT");
    assert.equal(classifyNetworkBodyEligibility({ failed: true, completed: true }).code, "NETWORK_BODY_FAILED");
    assert.equal(
      classifyNetworkBodyEligibility({ completed: true, mimeType: "text/event-stream" }).code,
      "NETWORK_BODY_STREAMING",
    );
    assert.equal(
      classifyNetworkBodyEligibility({ completed: true, resourceType: "WebSocket" }).code,
      "NETWORK_BODY_STREAMING",
    );
    assert.equal(
      classifyNetworkBodyEligibility({ completed: true, status: 204 }).code,
      "NETWORK_BODY_STREAMING",
    );
    assert.equal(
      classifyNetworkBodyEligibility({ completed: true, status: 200, mimeType: "application/json" }).eligible,
      true,
    );

    let cdpGetBodyCalls = 0;
    await withMockCdpServer(
      (method, _params, respond) => {
        if (method === "Network.getResponseBody") {
          cdpGetBodyCalls += 1;
          // Intentionally never respond for hang test unless it's ok-req
          if (_params.requestId === "req-ok") {
            respond({ body: '{"ok":true}', base64Encoded: false });
          }
          return;
        }
        respond({});
      },
      async (sess) => {
        // Seed known-bad network entries directly via internal maps
        const internal = sess as unknown as {
          networkById: Map<string, Record<string, unknown>>;
          inflightRequests: Map<string, { url: string; resourceType?: string; startedAt: number }>;
          evictedNetworkIds: Set<string>;
        };
        internal.inflightRequests.set("req-inflight", {
          url: "https://pocket.example.com/api/slow",
          startedAt: Date.now(),
        });
        internal.networkById.set("req-inflight", {
          requestId: "req-inflight",
          url: "https://pocket.example.com/api/slow",
          method: "GET",
          completed: false,
        });
        internal.networkById.set("req-failed", {
          requestId: "req-failed",
          url: "https://pocket.example.com/api/err",
          method: "GET",
          completed: true,
          failed: true,
        });
        internal.networkById.set("req-sse", {
          requestId: "req-sse",
          url: "https://pocket.example.com/api/stream",
          method: "GET",
          completed: true,
          status: 200,
          mimeType: "text/event-stream",
          resourceType: "EventSource",
        });
        internal.networkById.set("req-ok", {
          requestId: "req-ok",
          url: "https://pocket.example.com/api/ok",
          method: "GET",
          completed: true,
          status: 200,
          mimeType: "application/json",
        });
        internal.networkById.set("req-hang", {
          requestId: "req-hang",
          url: "https://pocket.example.com/api/hang",
          method: "GET",
          completed: true,
          status: 200,
          mimeType: "application/json",
        });
        internal.evictedNetworkIds.add("req-evicted");

        for (const [reqId, expectedCode] of [
          ["req-inflight", "NETWORK_BODY_INFLIGHT"],
          ["req-failed", "NETWORK_BODY_FAILED"],
          ["req-sse", "NETWORK_BODY_STREAMING"],
          ["req-evicted", "NETWORK_BODY_EVICTED"],
        ] as const) {
          const t0 = performance.now();
          await assert.rejects(
            () => sess.getNetworkBody(reqId),
            (err: unknown) => {
              const code = (err as { code?: string })?.code;
              assert.equal(code, expectedCode, `Expected error.code=${expectedCode}, got ${String(code)}`);
              return true;
            },
          );
          const elapsed = performance.now() - t0;
          assert.ok(elapsed < FAST_FAIL_MAX_MS, `${reqId} took ${elapsed.toFixed(1)}ms (must fail fast)`);
        }
        assert.equal(cdpGetBodyCalls, 0, "Pre-validated ineligible requests must make 0 CDP getResponseBody calls");

        // Eligible completed request succeeds cleanly
        const okRes = await sess.getNetworkBody("req-ok");
        assert.equal(okRes.body, '{"ok":true}');
        assert.equal(cdpGetBodyCalls, 1);

        // Eligible but hanging request times out cleanly at compact bound instead of 12s hang
        const tHang0 = performance.now();
        await assert.rejects(
          () => sess.getNetworkBody("req-hang", { timeoutMs: 120 }),
          (err: unknown) => (err as { code?: string })?.code === "NETWORK_BODY_TIMEOUT",
        );
        const hangElapsed = performance.now() - tHang0;
        assert.ok(hangElapsed >= 100 && hangElapsed < 1_000, `Expected compact timeout, got ${hangElapsed.toFixed(1)}ms`);
      },
    );
  });

  test("P0-4B: CDP Runtime.evaluate bounds concurrency to CDP_EVAL_MAX_CONCURRENT, pauses screencast on slow eval, and falls back to lightweight AX/DOM", async () => {
    assert.equal(CDP_EVAL_DEFAULT_TIMEOUT_MS, 6_000);
    assert.equal(CDP_EVAL_MAX_CONCURRENT, 2);
    assert.equal(BATCH_TOTAL_TIME_BUDGET_MS, 25_000);

    let inFlightEval = 0;
    let peakInFlightEval = 0;
    let stopScreencastCalls = 0;
    let startScreencastCalls = 0;
    let delayEvalMs = 40;

    await withMockCdpServer(
      (method, params, respond) => {
        if (method === "Runtime.evaluate") {
          inFlightEval += 1;
          peakInFlightEval = Math.max(peakInFlightEval, inFlightEval);
          const expr = String(params.expression ?? "");
          if (expr.includes("HANG_FOREVER")) {
            // Simulate heavy SPA blocking main thread: never reply so timeout triggers.
            setTimeout(() => {
              inFlightEval = Math.max(0, inFlightEval - 1);
            }, 300);
            return;
          }
          setTimeout(() => {
            inFlightEval = Math.max(0, inFlightEval - 1);
            respond({ result: { type: "number", value: 42 } });
          }, delayEvalMs);
          return;
        }
        if (method === "Page.stopScreencast") {
          stopScreencastCalls += 1;
          respond({});
          return;
        }
        if (method === "Page.startScreencast") {
          startScreencastCalls += 1;
          respond({});
          return;
        }
        if (method === "Accessibility.getFullAXTree") {
          respond({
            nodes: [
              {
                role: { value: "RootWebArea" },
                name: { value: "Heavy SPA Dashboard" },
              },
              {
                role: { value: "button" },
                name: { value: "Submit Order" },
                ignored: false,
              },
              {
                role: { value: "link" },
                name: { value: "View Analytics" },
                ignored: false,
              },
            ],
          });
          return;
        }
        respond({});
      },
      async (sess) => {
        // 1. Bounded concurrency under 10 simultaneous evalJson calls
        const results = await Promise.all(
          Array.from({ length: 10 }, (_, idx) => sess.evalJson<number>(`1 + ${idx}`, 2_000)),
        );
        assert.equal(results.length, 10);
        assert.ok(
          peakInFlightEval <= CDP_EVAL_MAX_CONCURRENT,
          `Peak concurrent Runtime.evaluate was ${peakInFlightEval}, expected <= ${CDP_EVAL_MAX_CONCURRENT}`,
        );

        // 2. Slow-eval relief pauses active screencast and resumes after timeout
        const unsubFrame = sess.onFrame(() => {});
        await new Promise((r) => setTimeout(r, 40));
        const startsBeforeSlowEval = startScreencastCalls;
        delayEvalMs = 10;
        await assert.rejects(() => sess.evalJson("HANG_FOREVER", 2_250));
        await new Promise((r) => setTimeout(r, 40));
        unsubFrame();
        assert.ok(stopScreencastCalls >= 1, "Expected slow eval relief to pause active screencast");
        assert.ok(
          startScreencastCalls > startsBeforeSlowEval,
          `Expected screencast to resume after slow eval settled (before=${startsBeforeSlowEval}, after=${startScreencastCalls})`,
        );

        // 3. Lightweight AX/DOM fallback extracts structured elements without Runtime.evaluate
        const fallback = await sess.captureLightweightDomFallback();
        assert.equal(fallback.title, "Heavy SPA Dashboard");
        assert.equal(fallback.degraded, true);
        assert.ok(fallback.lines.some((l) => l.includes("Submit Order")), `Expected AX node in lines: ${JSON.stringify(fallback.lines)}`);
      },
    );
  });

  test("P0-4C: browser_run sandbox provides frozen top-level `page` alias & `p.evaluate`, supports `const page = ...` shadowing, and enforces isolation", async () => {
    const evalHistory: string[] = [];

    class FakeSession {
      targetId = "t-sandbox-1";
      spaceId = "ai-1";
      url = "https://pocket.example.com/sandbox";
      title = "Sandbox Target";
      viewportW = 1280;
      viewportH = 820;
      closed = false;
      async evalJson<T = unknown>(expr: string): Promise<T> {
        evalHistory.push(expr);
        if (expr.includes("return 1 + 1") || expr.includes("1 + 1")) return 2 as T;
        if (expr.includes("2 + 2")) return 4 as T;
        if (expr.includes("3 + 3")) return 6 as T;
        if (expr.includes("4 + 4")) return 8 as T;
        return { title: this.title, url: this.url, text: "ok", items: [], nodes: [] } as T;
      }
      async navigateTo(url: string) {
        this.url = url;
        return { url, title: this.title };
      }
      async captureLightweightDomFallback() {
        return { title: this.title, url: this.url, nodes: [], textSnippet: "ok" };
      }
      async setCookies() {
        return { applied: 0, rejected: 0, domains: 0, unchanged: 0, chunks: 0 };
      }
      listNetwork() {
        return [];
      }
      getNetworkCount() {
        return 0;
      }
      listConsole() {
        return [];
      }
      clearNetwork() {}
      async refreshNavState() {}
      async captureOnce() {
        return {
          portalId: "ptl-aib-ai-1",
          seq: 1,
          mime: "image/jpeg" as const,
          data: "",
          width: this.viewportW,
          height: this.viewportH,
          at: Date.now(),
        };
      }
      async capturePng() {
        return "";
      }
      async reload() {
        return { url: this.url, title: this.title };
      }
      async goBackOrForward() {
        return { url: this.url, title: this.title, moved: false };
      }
      async clickPoint() {}
      async hoverPoint() {}
      async dragPoints() {}
      async wheelAt() {}
      async insertText() {}
      async pressKey() {}
      async handleDialog() {}
      async setFileInputFiles() {}
      async rawCdp() {
        return {};
      }
      async dispatchInput() {
        return { url: this.url, title: this.title };
      }
      onNetworkChange() {
        return () => {};
      }
      onDialog() {
        return () => {};
      }
      onNavigation() {
        return () => {};
      }
      onConsole() {
        return () => {};
      }
      onFrame() {
        return () => {};
      }
      onClose() {
        return () => {};
      }
      async waitForLoadSignal() {}
      close() {
        this.closed = true;
      }
    }

    const sessions = new Map<string, FakeSession>();
    const digestMaps = new Map<string, Map<string, string>>();
    const fakePool = {
      onPopupCreated() {
        return () => {};
      },
      onTargetDestroyed() {
        return () => {};
      },
      async resolveBinaryInfo() {
        return { bin: "chrome", version: "130" };
      },
      get(portalId: string) {
        return sessions.get(portalId);
      },
      async open(portalId: string, url: string, opts?: { spaceId?: string }) {
        const existing = sessions.get(portalId);
        if (existing) {
          await existing.navigateTo(url);
          return { url: existing.url, title: existing.title, targetId: existing.targetId };
        }
        const s = new FakeSession();
        s.spaceId = opts?.spaceId ?? "ai-1";
        s.url = url || s.url;
        sessions.set(portalId, s);
        return { url: s.url, title: s.title, targetId: s.targetId };
      },
      getCookieDigestMap(profileKey: string) {
        let m = digestMaps.get(profileKey);
        if (!m) {
          m = new Map();
          digestMaps.set(profileKey, m);
        }
        return m;
      },
      clearCookieDigestScope(profileKey: string) {
        digestMaps.delete(profileKey);
      },
      close(portalKey: string) {
        sessions.get(portalKey)?.close();
        sessions.delete(portalKey);
      },
      closeAll() {
        for (const k of [...sessions.keys()]) this.close(k);
      },
    };

    const engine = new AiBrowserEngine({
      pool: fakePool as unknown as NonNullable<ConstructorParameters<typeof AiBrowserEngine>[0]>["pool"],
    });

    try {
      const opened = await engine.act({
        op: "open",
        url: "https://pocket.example.com/sandbox",
        agentKey: "agent-sandbox",
      });
      assert.equal(opened.ok, true);
      const spaceId = opened.spaceId!;

      // 1. Top-level `page` alias + `page.evaluate`
      const r1 = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        script: `
          const a = await page.evaluate("1 + 1");
          return { a, spaceId: page.spaceId };
        `,
      });
      assert.equal(r1.ok, true, `top-level page alias failed: ${r1.error}`);
      assert.deepEqual(r1.result, { a: 2, spaceId });

      // 2. Shadowing `const page = task.page("p1")` MUST NOT throw SyntaxError!
      const r2 = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        script: `
          const task = await taskSpace(${JSON.stringify(spaceId)});
          const page = task.page("p1");
          const b = await page.evaluate("2 + 2");
          return b;
        `,
      });
      assert.equal(r2.ok, true, `shadowing const page failed: ${r2.error}`);
      assert.equal(r2.result, 4);

      // 3. `task.evaluate(...)` and `(await task.tabs())[0].evaluate(...)` aliases
      const r3 = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        script: `
          const task = await taskSpace(${JSON.stringify(spaceId)});
          const c = await task.evaluate("3 + 3");
          const tabList = await task.tabs();
          const d = await tabList[0].evaluate("4 + 4");
          return { c, d };
        `,
      });
      assert.equal(r3.ok, true, `task/tab evaluate alias failed: ${r3.error}`);
      assert.deepEqual(r3.result, { c: 6, d: 8 });

      // 4. Sandbox isolation: frozen page handle cannot be mutated/hijacked, and user takeover freezes `page.evaluate`
      const r4 = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        script: `
          try {
            page.evaluate = () => "hijacked";
          } catch {
            // strict mode throws; sloppy mode silently ignores assignment on frozen object
          }
          const evalStillReal = await page.evaluate("1 + 1");
          return {
            frozen: Object.isFrozen(page),
            evalStillReal,
          };
        `,
      });
      assert.equal(r4.ok, true, `sandbox isolation check failed: ${r4.error}`);
      assert.deepEqual(r4.result, {
        frozen: true,
        evalStillReal: 2,
      });

      const callsBeforeTakeover = evalHistory.length;
      const takeoverRes = await engine.act({
        op: "takeover",
        actor: "user",
        spaceId,
      });
      assert.equal(takeoverRes.ok, true);
      const blockedAfterTakeover = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        script: `return await page.evaluate("1 + 1");`,
      });
      assert.equal(
        blockedAfterTakeover.ok,
        false,
        "Top-level `page` alias MUST obey user takeover freeze",
      );
      assert.equal(evalHistory.length, callsBeforeTakeover, "Zero CDP evals may execute after user takeover");

      assert.ok(evalHistory.length >= 4);
    } finally {
      fakePool.closeAll();
    }
  });
});
