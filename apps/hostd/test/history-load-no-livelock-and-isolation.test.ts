import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { SessionHints } from "../src/sessionhint.ts";
import { hydrateAntigravityEventsAsync, UnifloAdapter } from "../src/uniflo.ts";

/**
 * Permanent regression & high-load stress suite for Bug #12 (history scroll-up stalls & reconnects):
 * - Root cause A (`bc8aa65f` + `05d99774`): `refreshDarwinFds({ force: true })` re-enqueued all PIDs
 *   on every concurrent/retried `sessionOf()` call while a forced probe was already running, livelocking
 *   `while (this.darwinLsofQueued.size)` for up to 258.8s in hostd logs.
 * - Root cause B (`587f7d99`): single shared `LOOPBACK_HTTP_AGENT` + `invalidateSessionEventsCache`
 *   wiping in-flight `before` history pages on every live SSE tick + zero LRU cache for immutable
 *   `before` pagination + synchronous back-to-back `JSON.parse` during multi-MB Antigravity hydration.
 */

test("Bug #12a: concurrent forced refreshDarwinFds bursts coalesce instead of livelocking", async () => {
  const pids = Array.from({ length: 38 }, (_, i) => ({ pid: 5000 + i, harness: "antigravity" }));
  let lsofCalls = 0;
  let active = 0;
  let peak = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const hints = new SessionHints("/fixture", {
    platform: "darwin",
    runLsof: async (batch) => {
      lsofCalls += 1;
      peak = Math.max(peak, ++active);
      if (lsofCalls === 1) await firstGate;
      active -= 1;
      return batch.map((p) => `p${p}\nn/fixture/.gemini/antigravity-cli/presence/00000000-0000-4000-8000-${String(p).padStart(12, "0")}.lock\n`).join("");
    },
  });

  const t0 = Date.now();
  const first = hints.refreshDarwinFds(pids, { force: true });
  // Simulate 50 concurrent/retried sessionOf() bursts arriving mid-probe with identical forced targets.
  const storm = Array.from({ length: 50 }, () => hints.refreshDarwinFds(pids, { force: true }));
  await new Promise((r) => setTimeout(r, 15));
  releaseFirst();
  await Promise.all([first, ...storm]);
  const elapsedMs = Date.now() - t0;

  assert.equal(peak, 1, "lsof probes must stay strictly serialized");
  assert.equal(lsofCalls, 1, `51 identical forced bursts must coalesce into 1 lsof batch, got ${lsofCalls}`);
  assert.ok(elapsedMs < 2_000, `forced burst stalled for ${elapsedMs}ms`);

  // After invalidatePid() for one PID mid-flight, only a fresh follow-up runs (still bounded).
  lsofCalls = 0;
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const hints2 = new SessionHints("/fixture", {
    platform: "darwin",
    runLsof: async () => {
      lsofCalls += 1;
      if (lsofCalls === 1) await secondGate;
      return "";
    },
  });
  const pA = hints2.refreshDarwinFds([pids[0]!], { force: true });
  hints2.invalidatePid(pids[0]!.pid);
  const pB = hints2.refreshDarwinFds([pids[0]!], { force: true });
  releaseSecond();
  await Promise.all([pA, pB]);
  assert.equal(lsofCalls, 2, "explicit invalidatePid mid-probe must trigger one targeted follow-up pass");
});

test("Bug #12b: immutable `before` history pages survive live SSE invalidation and reuse LRU cache", async () => {
  const hits = new Map<string, number>();
  let badBeforeHits = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname.endsWith("/events")) {
      const before = u.searchParams.get("before") ?? "";
      if (before === "invalid-uuid") {
        badBeforeHits += 1;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid before cursor" }));
        return;
      }
      const key = `${u.searchParams.get("limit")}:${before}`;
      hits.set(key, (hits.get(key) ?? 0) + 1);
      // Respond after a brief async tick so overlapping callers test single-flight survival across SSE ticks.
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        const events = Array.from({ length: 40 }, (_, i) => ({
          id: `e-${before || "head"}-${i}`,
          session: "antigravity:test-history",
          kind: i % 2 === 0 ? "user_message" : "assistant_message",
          text: `msg ${before || "head"} ${i}`,
          ts: 1_700_000_000_000 + i,
          pos: String(1000 - i),
        }));
        res.end(JSON.stringify({ events, next_before: before === "500" ? "200" : "500" }));
      }, 25);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const adapter = new UnifloAdapter(`http://127.0.0.1:${addr.port}`);
  try {
    // Fire two overlapping `before=500` pagination requests AND flood live SSE invalidation mid-flight.
    const p1 = adapter.events("antigravity:test-history", 200, "500");
    adapter.invalidateSessionEventsCache("antigravity:test-history");
    adapter.invalidateSessionEventsCache("antigravity:test-history");
    const p2 = adapter.events("antigravity:test-history", 200, "500");
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.nextBefore, "200");
    assert.equal(r2.nextBefore, "200");
    assert.equal(hits.get("200:500"), 1, "SSE invalidation must not cancel/duplicate in-flight `before` history reads");

    // Subsequent re-read of the exact immutable page hits the LRU cache even after another SSE tick.
    adapter.invalidateSessionEventsCache("antigravity:test-history");
    const r3 = await adapter.events("antigravity:test-history", 200, "500");
    assert.equal(r3.events.length, r1.events.length);
    assert.equal(hits.get("200:500"), 1, "cached `before` history page must survive head SSE invalidations");

    // Invalid cursor HTTP 400 surfaces cleanly and is NOT cached.
    await assert.rejects(() => adapter.events("antigravity:test-history", 200, "invalid-uuid"), /400/);
    await assert.rejects(() => adapter.events("antigravity:test-history", 200, "invalid-uuid"), /400/);
    assert.equal(badBeforeHits, 2, "error responses must never poison the history page cache");
  } finally {
    adapter.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Bug #12b: interactive `before` pagination bypasses saturated background pool", async () => {
  const releaseBg: Array<() => void> = [];
  let bgStarted = 0;
  let interactiveLatencyMs = -1;
  let drainAll = false;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!u.pathname.endsWith("/events")) {
      res.writeHead(404);
      res.end();
      return;
    }
    const before = u.searchParams.get("before") ?? "";
    if (before.startsWith("bg-")) {
      bgStarted += 1;
      if (drainAll) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ events: [], next_before: null }));
        return;
      }
      releaseBg.push(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ events: [], next_before: null }));
        }
      });
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        events: [
          {
            id: "fast-1",
            session: "codex:interactive",
            kind: "assistant_message",
            text: "ok",
            ts: 1_700_000_001_000,
            pos: "42",
          },
        ],
        next_before: "1",
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const adapter = new UnifloAdapter(`http://127.0.0.1:${addr.port}`);
  let bgPromises: Array<Promise<unknown>> = [];
  try {
    // Saturate the background pool with 20 stalled scans (> default 16 maxSockets).
    bgPromises = Array.from({ length: 20 }, (_, i) =>
      adapter.events("codex:bg", 300, `bg-${i}`, { priority: "background" }),
    );
    await new Promise((r) => setTimeout(r, 40));
    const observedBgStarted = bgStarted;
    assert.ok(observedBgStarted >= 1 && observedBgStarted <= 8, `background pool must be bounded independently (got ${observedBgStarted})`);

    const t0 = Date.now();
    const fast = await adapter.events("codex:interactive", 200, "999");
    interactiveLatencyMs = Date.now() - t0;
    assert.equal(fast.events[0]?.id, "fast-1");
    assert.ok(interactiveLatencyMs < 500, `interactive scroll-up blocked behind background pool (${interactiveLatencyMs}ms)`);
  } finally {
    drainAll = true;
    while (releaseBg.length > 0) releaseBg.pop()?.();
    await Promise.allSettled(bgPromises);
    adapter.stop();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Bug #12b: hydrateAntigravityEventsAsync yields between large JSON lines so heartbeats keep firing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-bug12-hydrate-"));
  try {
    const transcript = join(dir, "transcript.jsonl");
    const full = join(dir, "transcript_full.jsonl");
    writeFileSync(transcript, "", "utf8");
    const payload = "A".repeat(220_000);
    const lines: string[] = [];
    const events: Array<ConvEvent & Record<string, unknown>> = [];
    for (let i = 0; i < 8; i += 1) {
      const content = `HEAD_${i}_${payload}_TAIL_${i}`;
      lines.push(JSON.stringify({ step_index: i + 1, content }));
      events.push({
        id: `s${i + 1}:a`,
        session: "antigravity:big",
        kind: "assistant_message",
        text: `HEAD_${i}_${"A".repeat(32)}\n<truncated ${payload.length} bytes>\n${"A".repeat(32)}_TAIL_${i}`,
        ts: 1_700_000_000_000 + i,
        pos: String(i + 1),
      });
    }
    writeFileSync(full, `${lines.join("\n")}\n`, "utf8");

    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 1);
    try {
      const hydrated = await hydrateAntigravityEventsAsync("antigravity:big", events, transcript, dir);
      assert.equal(hydrated.length, 8);
      for (let i = 0; i < 8; i += 1) {
        const item = hydrated[i]!;
        assert.ok(
          item.kind === "assistant_message" && typeof item.text === "string" && !item.text.includes("<truncated "),
          `event ${i} should hydrate cleanly`,
        );
      }
      assert.ok(ticks >= 1, `event loop must yield during multi-step large transcript hydration (ticks=${ticks})`);
    } finally {
      clearInterval(timer);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
