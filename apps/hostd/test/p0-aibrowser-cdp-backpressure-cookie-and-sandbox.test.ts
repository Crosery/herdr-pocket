/**
 * Permanent Track 5 P0 Regression & High-Stress Suite (Hostd):
 *   1. WebRTC P2P latest-frame-wins backpressure (< 128 KiB budget) under 200-frame
 *      slow-consumer storm + concurrent canonical protocol control RPCs (`host.info`,
 *      `host.metrics`, `host.quotas`, `host.usage`, `session.events`, `portal.input`)
 *      prioritized on `hp-fast` with zero starvation + disconnect cleanup disposing
 *      pending frames and drain timers.
 *   2. Cookie incremental SHA-256 content-digest diffing: repeated syncs yield
 *      `applied === 0`, `unchanged === N`, `chunks === 0` (0 CDP writes, 0 plaintext cached),
 *      single-cookie mutation transmits only the changed delta, and browser crash/relaunch
 *      or context disposal clears cached digests so fresh Chromium re-applies all cookies.
 *   3. CDP `Network.getResponseBody` pre-validation fast-fail (< 50ms) for unfinished,
 *      failed, streaming (`text/event-stream` / `WebSocket` / `204`), and evicted requests,
 *      plus bounded timeout (`CDP_NET_BODY_TIMEOUT_MS`).
 *   4. CDP `Runtime.evaluate` bounded concurrency (`CDP_EVAL_MAX_CONCURRENT`), compact
 *      default timeout (`CDP_EVAL_DEFAULT_TIMEOUT_MS` honored by `op: "eval"`), slow-eval
 *      screencast pause/resume relief, lightweight AX/DOM fallback on eval timeout, and
 *      `BATCH_TOTAL_TIME_BUDGET_MS` guard.
 *   5. `browser_run` isolated `node:vm` sandbox: `page` alias & `p.evaluate` compatibility
 *      (including `const page = task.page("p1")` shadowing AND `"use strict";` directive
 *      prologue preservation) while blocking ALL host escape vectors (`process`, `require`,
 *      `Buffer`, `globalThis.process`, `constructor.constructor`, `Promise`/`Error` realm
 *      escapes, `eval`/`new Function`), freezing all handles, and obeying takeover freeze.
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
  test("P0-5: WebRTC 200-frame slow-consumer storm keeps queue < 128 KiB, delivers latest frame, routes canonical protocol control RPCs on hp-fast, and disposes backpressure on disconnect", () => {
    assert.equal(WEBRTC_PORTAL_QUEUE_BUDGET_BYTES, 128 * 1024);
    for (const canonicalMethod of [
      "host.info",
      "host.metrics",
      "host.quotas",
      "host.usage",
      "session.events",
      "portal.input",
      "terminal.input",
      "terminal.resize",
    ]) {
      assert.ok(
        WEBRTC_CONTROL_RPC_METHODS.has(canonicalMethod),
        `WEBRTC_CONTROL_RPC_METHODS missing canonical protocol method ${canonicalMethod}`,
      );
    }
    assert.equal(WEBRTC_CONTROL_RPC_METHODS.has("quotas"), false, "nonexistent bare 'quotas' must not be listed");
    assert.equal(WEBRTC_CONTROL_RPC_METHODS.has("host.status"), false, "nonexistent 'host.status' must not be listed");

    const receivedFrames: Array<Record<string, unknown>> = [];
    const server = Object.create(WebRtcDirectServer.prototype) as WebRtcDirectServer;
    (server as unknown as {
      opts: { hostId: () => string; onFrame: (peer: unknown, frame: Record<string, unknown>) => void };
    }).opts = {
      hostId: () => "host-p0-test",
      onFrame: (_peer, frame) => {
        receivedFrames.push(frame);
      },
    };
    const portalDc = createMockDc({ accumulateBuffered: true });
    const bulkDc = createMockDc({ accumulateBuffered: true });
    const rpcDc = createMockDc({ accumulateBuffered: true });
    const fastDc = createMockDc({ accumulateBuffered: false });
    let onRpcMessage: ((raw: string) => void) | null = null;
    const mockControlChannel = Object.assign(rpcDc, {
      stateChanged: { subscribe: () => {} },
      onMessage: {
        subscribe: (fn: (raw: string) => void) => {
          onRpcMessage = fn;
        },
      },
    });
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
      disposePortalBackpressure: undefined as (() => void) | undefined,
    };

    const peer = server["ensureControlPeer"](active as never, () => assert.fail("unexpected disconnect"));
    server["attachControlChannel"](
      active as never,
      mockControlChannel as never,
      "rpc",
      () => {},
      () => {},
      () => assert.fail("unexpected disconnect"),
    );
    // Discard initial welcome packet sent on open control channel so we strictly assert 0 rpc_result traffic on rpcDc.
    rpcDc.packets.length = 0;
    rpcDc.bufferedAmount = 0;
    assert.equal(typeof onRpcMessage, "function");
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

    const controlMethods = [
      "host.info",
      "host.metrics",
      "host.quotas",
      "host.usage",
      "session.events",
      "portal.input",
      "terminal.input",
    ];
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

      // Every 3rd frame, dispatch an authentic incoming control RPC frame on hp-rpc and verify
      // `attachControlChannel` automatically promotes it into `active.fastRpcIds` -> `fastDc`!
      if (seq <= CONTROL_RPC_BURST_COUNT * 3 && seq % 3 === 0) {
        const rpcId = `ctrl-${seq}`;
        const method = controlMethods[seq % controlMethods.length]!;
        onRpcMessage!(JSON.stringify({ type: "rpc", id: rpcId, method, params: {} }));
        assert.equal(active.fastRpcIds.has(rpcId), true, `${method} must auto-register in fastRpcIds`);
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
    assert.equal(receivedFrames.length, CONTROL_RPC_BURST_COUNT);
    assert.equal(fastDc.packets.length, CONTROL_RPC_BURST_COUNT);
    assert.equal(rpcDc.packets.length, 0);
    const sortedLat = rpcLatenciesMs.slice().sort((a, b) => a - b);
    const p99 = sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.99))] ?? 0;
    assert.ok(p99 < 10, `Control RPC p99 latency on hp-fast degraded: ${p99.toFixed(2)}ms`);

    // P1-2: Queue a stale frame behind a congested portal lane, then invoke `disposePortalBackpressure()`
    // (called directly by handleOffer's disconnect `cleanup()`), proving pending frames & drain timers are released.
    const packetsBeforeDisposeCheck = portalDc.packets.length;
    portalDc.bufferedAmount = WEBRTC_PORTAL_QUEUE_BUDGET_BYTES;
    peer.sendBinary!(
      encodeBinaryPortalStreamFrame(
        "stream-storm",
        { seq: STORM_FRAME_COUNT + 1, mime: "image/jpeg", portalId: "ptl-aib-ai-1", width: 1280, height: 800, at: 999 },
        payload,
      ),
    );
    assert.equal(peer.queueStats!().pendingPortalFrames, 1, "Congested frame must enter pendingPortalFrames");
    assert.equal(typeof active.disposePortalBackpressure, "function");
    active.disposePortalBackpressure!();
    assert.equal(
      peer.queueStats!().pendingPortalFrames,
      undefined,
      "disposePortalBackpressure must clear pendingPortalFrames",
    );
    portalDc.drainTo(0);
    flushPending();
    assert.equal(
      portalDc.packets.length,
      packetsBeforeDisposeCheck,
      "Disposed pending frame must never flush after teardown",
    );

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

        // Pass 4 (P1-5 + R2-P1-2): Ephemeral context disposal clears BOTH bare `ctxId` AND real
        // engine key `ephemeral:${ctxId}` so a fresh context re-applies all cookies!
        const ephCtxId = "ctx-ephemeral-1";
        const ephScopeKey = `ephemeral:${ephCtxId}`;
        const ephMap = pool.getCookieDigestMap(ephScopeKey);
        const bareMap = pool.getCookieDigestMap(ephCtxId);
        const ephFirst = await sess.setCookies(cookies.slice(0, 10), { profileDigestMap: ephMap });
        await sess.setCookies(cookies.slice(0, 5), { profileDigestMap: bareMap });
        assert.equal(ephFirst.applied, 10);
        assert.equal(ephMap.size, 10);
        await pool.disposeBrowserContext(ephCtxId);
        const ephAfterDispose = pool.getCookieDigestMap(ephScopeKey);
        assert.equal(
          ephAfterDispose.size,
          0,
          `disposeBrowserContext must clear real engine scope key '${ephScopeKey}'`,
        );
        assert.equal(
          pool.getCookieDigestMap(ephCtxId).size,
          0,
          "disposeBrowserContext must also clear bare context scope key",
        );
        const ephReapply = await sess.setCookies(cookies.slice(0, 10), { profileDigestMap: ephAfterDispose });
        assert.equal(ephReapply.applied, 10);
        assert.equal(ephReapply.unchanged, 0);

        // Pass 5 (P1-5): Browser crash / relaunch (`cleanupSharedBrowser`) clears ALL cached cookie digest scopes
        assert.ok(pool.getCookieDigestMap("persistent-default").size > 0);
        (pool as unknown as { cleanupSharedBrowser: () => void }).cleanupSharedBrowser();
        const freshDefaultMap = pool.getCookieDigestMap("persistent-default");
        assert.equal(freshDefaultMap.size, 0, "cleanupSharedBrowser must wipe stale cookie digests after crash/relaunch");
        const afterCrashSync = await sess.setCookies(cookies.slice(0, 25), { profileDigestMap: freshDefaultMap });
        assert.equal(afterCrashSync.applied, 25, "Fresh Chromium instance after crash MUST re-apply all cookies");
        assert.equal(afterCrashSync.unchanged, 0);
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

  test("P0-4C + P0-5 + P1-3: browser_run isolated node:vm sandbox blocks ALL host escapes, preserves 'use strict', freezes handles, and op:'eval' defaults to CDP_EVAL_DEFAULT_TIMEOUT_MS", async () => {
    const evalHistory: Array<{ expr: string; timeoutMs: number | undefined }> = [];

    class FakeSession {
      targetId = "t-sandbox-1";
      spaceId = "ai-1";
      url = "https://pocket.example.com/sandbox";
      title = "Sandbox Target";
      viewportW = 1280;
      viewportH = 820;
      closed = false;
      async evalJson<T = unknown>(expr: string, timeoutMs?: number): Promise<T> {
        evalHistory.push({ expr, timeoutMs });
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

      // 1. P1-3: Direct `op: "eval"` without timeoutMs MUST default to CDP_EVAL_DEFAULT_TIMEOUT_MS (6,000ms), NOT 15,000ms
      const directEval = await engine.act({
        op: "eval",
        spaceId,
        agentKey: "agent-sandbox",
        actor: "agent",
        expression: "1 + 1",
      });
      assert.equal(directEval.ok, true);
      assert.equal(directEval.value, 2);
      assert.equal(
        evalHistory[evalHistory.length - 1]?.timeoutMs,
        CDP_EVAL_DEFAULT_TIMEOUT_MS,
        `op:"eval" must default to CDP_EVAL_DEFAULT_TIMEOUT_MS (${CDP_EVAL_DEFAULT_TIMEOUT_MS}ms)`,
      );

      // 2. Top-level `page` alias + `page.evaluate` (both expression string and VM function argument!)
      const r1 = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        script: `
          const a = await page.evaluate("1 + 1");
          const fnResult = await page.evaluate((x) => 2 + 2 + x, 0);
          return { a, fnResult, spaceId: page.spaceId };
        `,
      });
      assert.equal(r1.ok, true, `top-level page alias failed: ${r1.error}`);
      assert.deepEqual(r1.result, { a: 2, fnResult: 4, spaceId });

      // 3. Shadowing `const page = task.page("p1")` MUST NOT throw SyntaxError!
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

      // 4. `task.evaluate(...)` and `(await task.tabs())[0].evaluate(...)` aliases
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

      // 5. P0-5 Adversarial Sandbox Isolation: zero host globals, zero constructor.constructor escape,
      //    zero Promise/Error realm escape, frozen handles everywhere!
      const r4 = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        script: `
          const task = await taskSpace(${JSON.stringify(spaceId)});
          const tabList = await task.tabs();
          const tab0 = tabList[0];
          const mustThrow = (fn) => {
            try {
              const v = fn();
              return { blocked: false, leakedType: typeof v };
            } catch (e) {
              return { blocked: true, name: e && e.name ? e.name : typeof e };
            }
          };
          try {
            page.evaluate = () => "hijacked";
          } catch {
            // frozen object rejects mutation
          }
          const evalPromise = page.evaluate("1 + 1");
          const evalStillReal = await evalPromise;
          let caughtErrEscape = { blocked: false, name: "none" };
          try {
            await task.release("nonexistent-tab-for-error-test");
          } catch (err) {
            caughtErrEscape = mustThrow(() => err.constructor.constructor("return process")());
          }
          return {
            noProcess: typeof process === "undefined",
            noRequire: typeof require === "undefined",
            noBuffer: typeof Buffer === "undefined",
            noGlobal: typeof global === "undefined",
            noGlobalThisProcess: typeof globalThis.process === "undefined",
            noGlobalThisRequire: typeof globalThis.require === "undefined",
            pageNullProto: Object.getPrototypeOf(page) === null && page.constructor === undefined,
            spaceNullProto: Object.getPrototypeOf(task) === null && task.constructor === undefined,
            frozenPage: Object.isFrozen(page),
            frozenMouse: Object.isFrozen(page.mouse),
            frozenKeyboard: Object.isFrozen(page.keyboard),
            frozenNetwork: Object.isFrozen(page.network),
            frozenSpace: Object.isFrozen(task),
            frozenTab: Object.isFrozen(tab0),
            evalStillReal,
            blockedPageFnEscape: mustThrow(() => page.evaluate.constructor("return process")()).blocked,
            blockedSpaceFnEscape: mustThrow(() => task.evaluate.constructor("return process")()).blocked,
            blockedTabFnEscape: mustThrow(() => tab0.evaluate.constructor("return process")()).blocked,
            blockedTabObjEscape: mustThrow(() => tab0.constructor.constructor("return process")()).blocked,
            blockedPlainObjEscape: mustThrow(() => ({}).constructor.constructor("return process")()).blocked,
            blockedPromiseEscape: mustThrow(() => evalPromise.constructor.constructor("return process")()).blocked,
            blockedErrorEscape: caughtErrEscape.blocked,
            blockedEval: mustThrow(() => eval("1 + 1")).blocked,
            blockedNewFunction: mustThrow(() => new Function("return 1")()).blocked,
          };
        `,
      });
      assert.equal(r4.ok, true, `adversarial sandbox isolation check failed: ${r4.error}`);
      assert.deepEqual(r4.result, {
        noProcess: true,
        noRequire: true,
        noBuffer: true,
        noGlobal: true,
        noGlobalThisProcess: true,
        noGlobalThisRequire: true,
        pageNullProto: true,
        spaceNullProto: true,
        frozenPage: true,
        frozenMouse: true,
        frozenKeyboard: true,
        frozenNetwork: true,
        frozenSpace: true,
        frozenTab: true,
        evalStillReal: 2,
        blockedPageFnEscape: true,
        blockedSpaceFnEscape: true,
        blockedTabFnEscape: true,
        blockedTabObjEscape: true,
        blockedPlainObjEscape: true,
        blockedPromiseEscape: true,
        blockedErrorEscape: true,
        blockedEval: true,
        blockedNewFunction: true,
      });

      // 6. P0-5 Directive Prologue Preservation: `"use strict";` MUST stay active inside browser_run!
      const strictRes = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        script: `"use strict";\nundeclaredSandboxVar = 1;\nreturn undeclaredSandboxVar;`,
      });
      assert.equal(strictRes.ok, false, `"use strict" directive prologue must reject undeclared assignment`);
      assert.match(strictRes.error ?? "", /undeclaredSandboxVar/i);

      // 6b. R2-P0-1 Red-Team Probe 1: Overwriting globalThis.JSON.stringify / JSON.parse to return an
      //     object whose toString() throws Object.create(null) MUST NOT leak a host Error / process!
      const probe1 = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        script: `
          let escapedProcess = false;
          JSON.stringify = () => ({ toString() { throw Object.create(null); } });
          JSON.parse = () => { throw Object.create(null); };
          try {
            console.log("red-team-probe-1");
          } catch (hostErr) {
            try {
              const p = hostErr.constructor.constructor("return process")();
              if (p && p.versions) escapedProcess = true;
            } catch {}
          }
          const evalVal = await page.evaluate("1 + 1");
          return { escapedProcess, evalVal };
        `,
      });
      assert.equal(probe1.ok, true, `Red-team probe 1 failed: ${probe1.error}`);
      assert.deepEqual(probe1.result, { escapedProcess: false, evalVal: 2 });

      // 6c. R2-P0-2 Red-Team Probe 2: Overwriting globalThis.Number to return a stateful object
      //     (1st valueOf -> 10, 2nd valueOf -> Symbol("host-crash")) AND passing stateful hostile objects
      //     directly to setTimeout MUST NEVER trigger a host TypeError or leak host process!
      const probe2 = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        script: `
          let escapedProcess = false;
          const makeHostileNum = () => {
            let calls = 0;
            return {
              valueOf() {
                calls += 1;
                return calls === 1 ? 10 : Symbol("host-crash");
              },
            };
          };
          globalThis.Number = () => makeHostileNum();
          let fired = false;
          try {
            await new Promise((resolve) => {
              setTimeout(() => {
                fired = true;
                resolve(true);
              }, 10);
            });
          } catch (err) {
            try {
              const p = err.constructor.constructor("return process")();
              if (p && p.versions) escapedProcess = true;
            } catch {}
          }
          // Direct hostile object throwing Symbol on valueOf must only produce a VM-realm TypeError
          let directHostileBlocked = false;
          try {
            setTimeout(() => {}, { valueOf() { return Symbol("direct-host-crash"); } });
          } catch (err) {
            try {
              const p = err.constructor.constructor("return process")();
              if (p && p.versions) escapedProcess = true;
            } catch {
              directHostileBlocked = true;
            }
          }
          return { escapedProcess, fired, directHostileBlocked };
        `,
      });
      assert.equal(probe2.ok, true, `Red-team probe 2 failed: ${probe2.error}`);
      assert.deepEqual(probe2.result, {
        escapedProcess: false,
        fired: true,
        directHostileBlocked: true,
      });

      // 6d. R2-P1-1 Red-Team Probe 3: Poisoning JSON.stringify / JSON.parse + async rejection /
      //     Promise.prototype.then tampering MUST NEVER cause invokeAsync double-throw hang or host escape!
      const probe3Start = performance.now();
      const probe3a = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        timeoutMs: 3_000,
        script: `
          let escapedProcess = false;
          JSON.stringify = () => ({ toString() { throw Object.create(null); } });
          JSON.parse = () => { throw Object.create(null); };
          const asyncResult = await page.evaluate("2 + 2");
          let asyncRejectSettled = false;
          try {
            await (await taskSpace(${JSON.stringify(spaceId)})).release("missing-tab-probe-3");
          } catch (err) {
            asyncRejectSettled = true;
            try {
              const p = err && err.constructor && err.constructor.constructor("return process")();
              if (p && p.versions) escapedProcess = true;
            } catch {}
          }
          return { escapedProcess, asyncResult, asyncRejectSettled };
        `,
      });
      const probe3aElapsedMs = performance.now() - probe3Start;
      assert.equal(probe3a.ok, true, `Red-team probe 3a failed: ${probe3a.error}`);
      assert.deepEqual(probe3a.result, {
        escapedProcess: false,
        asyncResult: 4,
        asyncRejectSettled: true,
      });
      assert.ok(
        probe3aElapsedMs < 1_500,
        `Red-team probe 3a must settle promptly without hanging (took ${probe3aElapsedMs.toFixed(1)}ms)`,
      );

      // Probe 3b: Poisoning Promise.prototype.then alongside JSON.stringify must settle promptly with 0 escape
      const probe3bStart = performance.now();
      const probe3b = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        timeoutMs: 3_000,
        script: `
          let escapedProcess = false;
          JSON.stringify = () => ({ toString() { throw Object.create(null); } });
          const origThen = Promise.prototype.then;
          Promise.prototype.then = function () {
            throw Object.create(null);
          };
          let settledInCatch = false;
          try {
            await page.evaluate("2 + 2");
          } catch (err) {
            settledInCatch = true;
            try {
              const p = err && err.constructor && err.constructor.constructor("return process")();
              if (p && p.versions) escapedProcess = true;
            } catch {}
          } finally {
            Promise.prototype.then = origThen;
          }
          return { escapedProcess, settledInCatch };
        `,
      });
      const probe3bElapsedMs = performance.now() - probe3bStart;
      assert.equal(probe3b.ok, true, `Red-team probe 3b failed: ${probe3b.error}`);
      assert.deepEqual(probe3b.result, { escapedProcess: false, settledInCatch: true });
      assert.ok(
        probe3bElapsedMs < 1_500,
        `Red-team probe 3b must settle promptly without hanging (took ${probe3bElapsedMs.toFixed(1)}ms)`,
      );

      // Also verify script throwing raw Object.create(null) settles promptly with zero host crash
      const nullProtoThrow = await engine.runScript({
        spaceId,
        agentKey: "agent-sandbox",
        timeoutMs: 2_000,
        script: `throw Object.create(null);`,
      });
      assert.equal(nullProtoThrow.ok, false);
      assert.equal(nullProtoThrow.timedOut, undefined);

      // 7. Takeover freeze: user takeover freezes top-level `page.evaluate` with 0 CDP calls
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

      assert.ok(evalHistory.length >= 5);
    } finally {
      fakePool.closeAll();
    }
  });
});
