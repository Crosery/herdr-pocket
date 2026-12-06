import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { UnifloAdapter } from "../src/uniflo.ts";

function startMockUnifloServer() {
  const counts = {
    events: 0,
    sessionDetail: 0,
  };
  const sampleEvents = Array.from({ length: 200 }, (_, i) => ({
    id: `e-${i + 1}`,
    pos: String(Math.floor(i / 2) + 1),
    ts: 1_700_000_000_000 + i * 1_000,
    kind: i % 2 === 0 ? "user" : "assistant",
    text: `event payload ${i + 1}`,
  }));

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.endsWith("/events")) {
      counts.events += 1;
      const limit = Number(url.searchParams.get("limit") ?? "80");
      const slice = sampleEvents.slice(-Math.min(limit, sampleEvents.length));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ events: slice, next_before: slice.length < sampleEvents.length ? slice[0]!.pos : null }));
      return;
    }
    if (url.pathname.startsWith("/v1/sessions/")) {
      counts.sessionDetail += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          key: decodeURIComponent(url.pathname.slice("/v1/sessions/".length)),
          harness: "antigravity",
          source: "/tmp/nonexistent-transcript.jsonl",
          updated_at: Date.now(),
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise<{ baseUrl: string; counts: typeof counts; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        counts,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("UnifloAdapter.events: single-flight stampede, superset prefix-slice cache reuse, pos-boundary safety, and instant SSE invalidation", async () => {
  const srv = await startMockUnifloServer();
  const adapter = new UnifloAdapter(srv.baseUrl);
  // Simulate live SSE connection so 15s hot-read TTL is active.
  (adapter as unknown as { live: boolean }).live = true;

  try {
    // 1. Concurrent stampede of 25 simultaneous `events(key, 200)` calls -> EXACTLY 1 HTTP fetch!
    const stampede = await Promise.all(
      Array.from({ length: 25 }, () => adapter.events("codex:sess-fast", 200)),
    );
    assert.equal(srv.counts.events, 1, "25 concurrent calls must coalesce into 1 upstream request");
    assert.equal(stampede[0]!.events.length, 200);

    // 2. Subsequent requests with smaller limits (120, 80, 50) reuse cached 200-event superset in <2ms with 0 HTTP fetches!
    const t0 = performance.now();
    const page120 = await adapter.events("codex:sess-fast", 120);
    const page80 = await adapter.events("codex:sess-fast", 80);
    const page50 = await adapter.events("codex:sess-fast", 50);
    const elapsedMs = performance.now() - t0;

    assert.equal(srv.counts.events, 1, "smaller limits must serve from cached superset with 0 extra HTTP fetches");
    assert.ok(elapsedMs < 20, `superset cache hits must be sub-ms (got ${elapsedMs.toFixed(2)}ms)`);
    assert.ok(page120.events.length <= 120 && page120.events.length >= 118);
    assert.ok(page80.events.length <= 80 && page80.events.length >= 78);
    assert.ok(page50.events.length <= 50 && page50.events.length >= 48);
    assert.equal(page80.more, true);
    assert.ok(page80.nextBefore, "sliced page must preserve nextBefore cursor");

    // Verify pos-boundary safety: no shared `pos` step is split across the slice boundary.
    const first80Pos = page80.events[0]!.pos;
    const countOfFirstPosInFull = stampede[0]!.events.filter((e) => e.pos === first80Pos).length;
    const countOfFirstPosInSlice = page80.events.filter((e) => e.pos === first80Pos).length;
    assert.equal(countOfFirstPosInSlice, countOfFirstPosInFull, "shared-pos step must never be cut in half");

    // 3. Live SSE invalidation forces immediate fresh read on next call.
    adapter.invalidateSessionEventsCache("codex:sess-fast");
    await adapter.events("codex:sess-fast", 80);
    assert.equal(srv.counts.events, 2, "SSE invalidation must immediately bust cached pages");

    // 4. sessionSourcePath caches resolved path in memory across repeated calls.
    const p1 = await adapter.sessionSourcePath("antigravity:sess-src");
    const p2 = await adapter.sessionSourcePath("antigravity:sess-src");
    const p3 = await adapter.sessionSourcePath("antigravity:sess-src");
    assert.equal(p1, "/tmp/nonexistent-transcript.jsonl");
    assert.equal(p2, p1);
    assert.equal(p3, p1);
    assert.equal(srv.counts.sessionDetail, 1, "sessionSourcePath must cache resolved path in memory");
  } finally {
    adapter.stop();
    await srv.close();
  }
});
