import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { computeJitteredBackoff, Host } from "../src/host.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

describe("CHAOS-HOSTD-01: 200-way Uniflo.events() stampede, LRU cap & in-flight SSE invalidation race", () => {
  test("coalesces 200 concurrent reads across 10 sessions into 10 HTTP fetches, caps cache <=32, and prevents stale in-flight write after SSE invalidation", async () => {
    let httpCalls = 0;
    const versionBySession = new Map<string, number>();
    let releaseRaceFetch: (() => void) | null = null;

    const server: Server = createServer((req, res) => {
      const m = /\/v1\/sessions\/([^/]+)\/events/.exec(req.url ?? "");
      if (!m) {
        res.writeHead(404);
        res.end();
        return;
      }
      const sk = decodeURIComponent(m[1]!);
      httpCalls += 1;
      const ver = versionBySession.get(sk) ?? 1;

      const reply = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            events: [{ id: `${sk}-v${ver}`, kind: "assistant_message", text: `v${ver}`, ts: Date.now() }],
            next_before: null,
          }),
        );
      };

      if (sk === "claude:race" && ver === 1) {
        releaseRaceFetch = reply;
        return;
      }
      setTimeout(reply, 15);
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const uniflo = new UnifloAdapter(`http://127.0.0.1:${port}`);

    try {
      // 1. 200-way concurrent stampede across 10 sessions (20 concurrent callers each) -> ONLY 10 HTTP calls!
      const calls: Array<Promise<{ events: any[] }>> = [];
      for (let i = 0; i < 200; i += 1) {
        calls.push(uniflo.events(`claude:s${i % 10}`, 120));
      }
      const results = await Promise.all(calls);
      assert.equal(results.length, 200);
      assert.equal(httpCalls, 10, `expected 10 coalesced HTTP reads for 200 callers, got ${httpCalls}`);

      // 2. CRITICAL IN-FLIGHT SSE INVALIDATION RACE:
      // Fetch v1 starts -> live SSE invalidates while v1 is in-flight -> v1 returns -> MUST NOT poison hot cache!
      versionBySession.set("claude:race", 1);
      const pStale = uniflo.events("claude:race", 120);
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(releaseRaceFetch, "race fetch must be in-flight");

      // SSE event arrives updating session to v2 while v1 is still flying!
      versionBySession.set("claude:race", 2);
      uniflo.invalidateSessionEventsCache("claude:race");

      // Release slow v1 response
      (releaseRaceFetch as () => void)();
      await pStale;

      // Next read MUST NOT receive poisoned stale v1 from cache — MUST fetch fresh v2!
      const after = await uniflo.events("claude:race", 120);
      assert.equal(
        after.events[0]?.id,
        "claude:race-v2",
        "in-flight stale v1 response MUST NOT overwrite hot cache after SSE invalidation!",
      );

      // 3. 60-session cache cap test -> internal cache size strictly <= 32 (zero unbounded RAM leak).
      for (let i = 0; i < 60; i += 1) {
        await uniflo.events(`claude:cap-${i}`, 80);
      }
      const internalSize = (uniflo as unknown as { eventsCache: Map<string, unknown> }).eventsCache.size;
      assert.ok(internalSize <= 32, `Uniflo eventsCache grew to ${internalSize} > 32`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("CHAOS-HOSTD-02 & 03: Live 1-miss heartbeat survival & 10,000-device anti-thundering-herd jitter", () => {
  test("Host survives 1 dropped pong on weak uplink without reconnecting, then drops cleanly on 2 consecutive misses", async () => {
    const wss = new WebSocketServer({ noServer: true, autoPong: false });
    let opened = 0;
    let pingsOnConn1 = 0;
    const server: Server = createServer();
    server.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        opened += 1;
        const connNo = opened;
        ws.on("ping", (data) => {
          if (connNo === 1) {
            pingsOnConn1 += 1;
            // Drop the 1st ping (transient weak-network stall), answer the 2nd ping, then drop 3rd & 4th!
            if (pingsOnConn1 === 2) {
              ws.pong(data);
            }
          }
        });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const h = new Host({ config: { server: url, token: "t", deviceId: "d", name: "chaos-host" }, log: () => {} });
    h.heartbeatMs = 80;
    try {
      (h as unknown as { connect(): void }).connect();
      // Wait through 2.5 heartbeat intervals: ping #1 dropped, ping #2 answered -> MUST still be on connection #1!
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(opened, 1, `Host prematurely reconnected after 1 single missed pong (opened=${opened})`);
      assert.ok(pingsOnConn1 >= 2, `expected >=2 pings on conn #1, got ${pingsOnConn1}`);

      // Now pings #3 and #4 are both dropped -> MUST detect dead link and open conn #2 cleanly!
      const deadline = Date.now() + 3_000;
      while (opened < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(opened >= 2, "Host must reconnect after 2 consecutive missed pongs");
    } finally {
      h.stop();
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.closeAllConnections();
      server.close();
    }
  });

  test("computeJitteredBackoff disperses 10,000 reconnecting devices and resists NaN/Infinity RNG", () => {
    let seed = 0x13579bdf;
    const rng = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const samples: number[] = [];
    for (let i = 0; i < 10_000; i += 1) {
      const d = computeJitteredBackoff(500, 4, 30_000, rng); // exp=8000 -> [4000, 8000]
      assert.ok(d >= 4_000 && d <= 8_000, `out-of-bounds jitter delay ${d}`);
      samples.push(d);
    }
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    const variance = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length;
    const stdDev = Math.sqrt(variance);
    assert.ok(stdDev > 800, `jitter stdDev ${stdDev.toFixed(1)} too narrow (thundering herd risk)`);

    // Adversarial RNG values must never produce NaN, negative, or >cap delays
    for (const bad of [NaN, Infinity, -Infinity, -100, 999]) {
      const d = computeJitteredBackoff(500, 3, 30_000, () => bad);
      assert.ok(Number.isFinite(d) && d >= 50 && d <= 30_000, `bad rng ${bad} yielded ${d}`);
    }
  });
});
