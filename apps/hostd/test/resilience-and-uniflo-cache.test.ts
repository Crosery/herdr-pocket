import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { computeJitteredBackoff } from "../src/host.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

describe("B-NET-04: Hostd jittered reconnect backoff", () => {
  test("computeJitteredBackoff produces bounded jittered delays without thundering-herd lockstep", () => {
    // Low RNG (0.0) -> 50% of cap; High RNG (1.0) -> 100% of cap (equal jitter).
    const low0 = computeJitteredBackoff(500, 0, 30_000, () => 0);
    const high0 = computeJitteredBackoff(500, 0, 30_000, () => 1);
    assert.equal(low0, 250);
    assert.equal(high0, 500);

    // Never exceeds maxMs even after many attempts.
    const capped = computeJitteredBackoff(500, 20, 30_000, () => 1);
    assert.equal(capped, 30_000);
    const cappedLow = computeJitteredBackoff(500, 20, 30_000, () => 0);
    assert.equal(cappedLow, 15_000);
  });
});

describe("B-CHAT-03: UnifloAdapter.events() short-TTL hot cache, single-flight coalescing & SSE invalidation", () => {
  test("coalesces concurrent identical events() reads, serves hot cache within TTL, and invalidates on live SSE event", async () => {
    let httpCalls = 0;
    let version = 1;
    const server: Server = createServer((req, res) => {
      if (req.url?.includes("/events")) {
        httpCalls += 1;
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              events: [{ id: `ev-v${version}`, kind: "assistant_message", text: `reply v${version}`, ts: Date.now() }],
              next_before: null,
            }),
          );
        }, 20);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const uniflo = new UnifloAdapter(`http://127.0.0.1:${port}`);

    try {
      // 1. Two concurrent identical calls share 1 HTTP request (single-flight).
      const [a, b] = await Promise.all([
        uniflo.events("claude:s1", 120),
        uniflo.events("claude:s1", 120),
      ]);
      assert.equal(httpCalls, 1, "concurrent identical events() must coalesce into 1 Uniflo HTTP read");
      assert.equal(a.events[0]?.id, "ev-v1");
      assert.equal(b.events[0]?.id, "ev-v1");

      // 2. Immediate follow-up read hits short-TTL hot cache (0 extra HTTP calls).
      const c = await uniflo.events("claude:s1", 120);
      assert.equal(httpCalls, 1, "immediate repeat read must hit short-TTL hot cache");
      assert.equal(c.events[0]?.id, "ev-v1");

      // 3. Different `before` pagination cursor bypasses hot cache cleanly.
      await uniflo.events("claude:s1", 120, "cursor-older");
      assert.equal(httpCalls, 2);

      // 4. Invalidating session (e.g. on live SSE event) forces fresh read immediately.
      version = 2;
      uniflo.invalidateSessionEventsCache("claude:s1");
      const d = await uniflo.events("claude:s1", 120);
      assert.equal(httpCalls, 3, "invalidation must immediately bypass hot cache");
      assert.equal(d.events[0]?.id, "ev-v2");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
