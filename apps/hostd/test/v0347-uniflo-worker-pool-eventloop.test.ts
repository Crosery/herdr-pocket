import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { UnifloAdapter } from "../src/uniflo.ts";
import { UnifloJsonWorkerPool, UNIFLO_JSON_WORKER_POOL_MAX, defaultUnifloWorkerPool } from "../src/unifloJsonWorkerPool.ts";
import {
  BoundedUnifloSemaphore,
  UNIFLO_JSON_WORKER_BYTES,
  UNIFLO_LOOPBACK_INTERACTIVE_EVENTS_TIMEOUT_MS,
  getUnifloJson,
  isLoopbackHttpBase,
  resolveEffectiveUnifloTimeoutMs,
  resolveUnifloRequestPriority,
} from "../src/unifloTransport.ts";

function buildUnifloPagePayload(targetBytes: number): Buffer {
  const unitText = '对话内容\\n{"tool":"read_file","status":"ok","snippet":"const value = \\"utf8-验证\\";"}\\n'.repeat(8);
  const events: Array<Record<string, unknown>> = [];
  let estimated = 64;
  let idx = 0;
  while (estimated < targetBytes) {
    const item = {
      id: `ev-${idx}`,
      pos: String(idx),
      ts: 1_760_000_000_000 + idx,
      kind: idx % 2 === 0 ? "assistant_message" : "tool_call",
      text: unitText,
      meta: { step: idx, nested: { ok: true, labels: ["sync", "history"] } },
    };
    events.push(item);
    estimated += unitText.length + 140;
    idx++;
  }
  return Buffer.from(JSON.stringify({ events, hasMore: true, total: events.length }), "utf8");
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out.buffer;
}

describe("T-025: Resident Uniflo JSON worker pool, priority scheduling & 6x2MiB event-loop lag", () => {
  test("UNIFLO_JSON_WORKER_BYTES offloads >=256 KiB pages while keeping small pages inline and zero-spawn", async (t) => {
    assert.equal(UNIFLO_JSON_WORKER_BYTES, 256 * 1024);
    defaultUnifloWorkerPool.drainIdle();
    const smallPayload = Buffer.from(JSON.stringify({ ok: true, items: Array.from({ length: 10 }, (_, i) => ({ id: i })) }));
    assert.ok(smallPayload.byteLength < UNIFLO_JSON_WORKER_BYTES);

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(smallPayload);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.close();
      defaultUnifloWorkerPool.drainIdle();
    });
    const port = (server.address() as { port: number }).port;
    const sem = new BoundedUnifloSemaphore(6);
    const spawnsBefore = defaultUnifloWorkerPool.stats().spawns;

    const result = await getUnifloJson(`http://127.0.0.1:${port}`, "/v1/small", sem, { timeoutMs: 5_000 }) as { ok: boolean };
    assert.equal(result.ok, true);
    assert.equal(defaultUnifloWorkerPool.stats().spawns, spawnsBefore, "small <256KiB payload must stay inline with 0 worker spawns");
  });

  test("6 x 2 MiB concurrent Uniflo history decodes reuse <=2 resident workers and keep main-thread event-loop lag bounded", async (t) => {
    defaultUnifloWorkerPool.drainIdle();
    const page2MiB = buildUnifloPagePayload(2 * 1024 * 1024);
    assert.ok(page2MiB.byteLength >= 2 * 1024 * 1024, `expected >=2MiB payload, got ${page2MiB.byteLength}`);

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(page2MiB);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.close();
      defaultUnifloWorkerPool.drainIdle();
    });
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const sem = new BoundedUnifloSemaphore(6);

    const spawnsStart = defaultUnifloWorkerPool.stats().spawns;
    const completedStart = defaultUnifloWorkerPool.stats().completed;

    // Wave 1 (cold pool startup -> spawns at most UNIFLO_JSON_WORKER_POOL_MAX resident workers)
    const wave1 = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        getUnifloJson(baseUrl, `/v1/sessions/cold-${i}/events`, sem, { timeoutMs: 10_000, priority: "interactive" }),
      ),
    ) as Array<{ events: unknown[]; hasMore: boolean }>;
    assert.equal(wave1.length, 6);
    for (const page of wave1) {
      assert.equal(page.hasMore, true);
      assert.ok(page.events.length > 100);
    }
    const afterWave1 = defaultUnifloWorkerPool.stats();
    assert.ok(
      afterWave1.spawns - spawnsStart <= UNIFLO_JSON_WORKER_POOL_MAX,
      `wave 1 must spawn <= ${UNIFLO_JSON_WORKER_POOL_MAX} workers (got ${afterWave1.spawns - spawnsStart})`,
    );

    // Wave 2 (warm resident pool -> 0 new worker spawns, measure main-thread event-loop lag!)
    const hist = monitorEventLoopDelay({ resolution: 5 });
    hist.enable();
    const t0 = performance.now();
    const wave2 = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        getUnifloJson(baseUrl, `/v1/sessions/warm-${i}/events`, sem, { timeoutMs: 10_000, priority: "interactive" }),
      ),
    ) as Array<{ events: unknown[]; hasMore: boolean }>;
    const warmElapsedMs = performance.now() - t0;
    hist.disable();

    assert.equal(wave2.length, 6);
    const afterWave2 = defaultUnifloWorkerPool.stats();
    assert.equal(afterWave2.spawns, afterWave1.spawns, "warm 6x2MiB burst must reuse resident workers with 0 new spawns");
    assert.equal(afterWave2.completed - completedStart, 12);

    const warmMaxLagMs = hist.max / 1e6;
    // Even on loaded dev/CI machines, off-thread resident pool avoids multi-hundred-ms main-thread stalls
    assert.ok(
      warmMaxLagMs < 100,
      `warm 6x2MiB concurrent decode main-thread max lag too high: ${warmMaxLagMs.toFixed(1)}ms (elapsed ${warmElapsedMs.toFixed(1)}ms)`,
    );
  });

  test("interactive priority decodes always preempt queued background decodes", async (t) => {
    const pool = new UnifloJsonWorkerPool({ maxWorkers: 1, idleMs: 5_000 });
    t.after(() => pool.close());
    const ctrl = new AbortController();

    // Warm the single worker first so scheduling order is deterministic without spawn jitter
    await pool.parse(toArrayBuffer(Buffer.from('{"warmup":true}')), { priority: "interactive", signal: ctrl.signal });

    const payload = buildUnifloPagePayload(300 * 1024);
    const order: string[] = [];

    // Occupy the single worker, then enqueue 2 background followed by 2 interactive tasks
    const pLead = pool.parse(toArrayBuffer(payload), { priority: "background", signal: ctrl.signal }).then(() => order.push("lead"));
    const pBg1 = pool.parse(toArrayBuffer(payload), { priority: "background", signal: ctrl.signal }).then(() => order.push("bg-1"));
    const pBg2 = pool.parse(toArrayBuffer(payload), { priority: "background", signal: ctrl.signal }).then(() => order.push("bg-2"));
    const pInt1 = pool.parse(toArrayBuffer(payload), { priority: "interactive", signal: ctrl.signal }).then(() => order.push("int-1"));
    const pInt2 = pool.parse(toArrayBuffer(payload), { priority: "interactive", signal: ctrl.signal }).then(() => order.push("int-2"));

    await Promise.all([pLead, pBg1, pBg2, pInt1, pInt2]);
    assert.deepEqual(order, ["lead", "int-1", "int-2", "bg-1", "bg-2"]);
    assert.equal(pool.stats().spawns, 1, "all 6 tasks must run on the single resident worker");
  });

  test("preserves SyntaxError without killing healthy worker, supports abort cancellation, and auto-reaps idle workers", async (t) => {
    const pool = new UnifloJsonWorkerPool({ maxWorkers: 1, idleMs: 80 });
    t.after(() => pool.close());
    const ctrl = new AbortController();

    // 1) SyntaxError preserves exact error type and keeps worker alive for next parse
    await assert.rejects(
      pool.parse(toArrayBuffer(Buffer.from("{invalid")), { signal: ctrl.signal }),
      { name: "SyntaxError" },
    );
    const spawnsAfterErr = pool.stats().spawns;
    assert.equal(spawnsAfterErr, 1);

    const ok = await pool.parse(toArrayBuffer(Buffer.from('{"recovered":1}')), { signal: ctrl.signal });
    assert.deepEqual(ok, { recovered: 1 });
    assert.equal(pool.stats().spawns, spawnsAfterErr, "SyntaxError must not kill reusable warm worker");

    // 2) Aborting an active parse terminates that worker and lets the next waiter recover on a replacement worker
    const payload = buildUnifloPagePayload(512 * 1024);
    const abortActive = new AbortController();
    const abortedPromise = assert.rejects(
      pool.parse(toArrayBuffer(payload), { signal: abortActive.signal }),
      { name: "AbortError" },
    );
    const queuedPromise = pool.parse(toArrayBuffer(Buffer.from('{"afterAbort":true}')), { signal: ctrl.signal });
    abortActive.abort(Object.assign(new Error("aborted"), { name: "AbortError" }));
    await abortedPromise;
    assert.deepEqual(await queuedPromise, { afterAbort: true });

    // 3) Idle reclamation frees worker after idleMs, then lazily respawns on next parse
    await sleep(160);
    assert.equal(pool.stats().totalWorkers, 0, "idle worker must be reaped after idleMs");
    assert.deepEqual(await pool.parse(toArrayBuffer(Buffer.from('{"respawned":true}')), { signal: ctrl.signal }), { respawned: true });
    assert.equal(pool.stats().totalWorkers, 1);
  });

  test("T-028 offline loopback: 50 slow background polls + 6x2MiB JSON decode never starve interactive session.events (initial + before pagination)", async (t) => {
    defaultUnifloWorkerPool.drainIdle();

    // Verify classification and loopback timeout budget policies
    assert.equal(isLoopbackHttpBase("http://127.0.0.1:7311"), true);
    assert.equal(isLoopbackHttpBase("http://localhost:7311"), true);
    assert.equal(isLoopbackHttpBase("http://[::1]:7311"), true);
    assert.equal(isLoopbackHttpBase("http://pocket.example.com"), false);

    assert.equal(resolveUnifloRequestPriority("/v1/sessions/s1/usage", "interactive"), "background");
    assert.equal(resolveUnifloRequestPriority("/v1/usage?group_by=model", "interactive"), "background");
    assert.equal(resolveUnifloRequestPriority("/v1/sessions?limit=300&q=is:root", "interactive"), "background");
    assert.equal(resolveUnifloRequestPriority("/v1/sessions/s1/events?limit=80", "interactive"), "interactive");
    assert.equal(resolveUnifloRequestPriority("/v1/sessions/s1/events?limit=80&before=40", "interactive"), "interactive");

    assert.equal(
      resolveEffectiveUnifloTimeoutMs("http://127.0.0.1:7311", "/v1/sessions/s1/events?limit=80&before=40", "interactive", 5_000),
      UNIFLO_LOOPBACK_INTERACTIVE_EVENTS_TIMEOUT_MS,
    );
    assert.equal(
      resolveEffectiveUnifloTimeoutMs("http://127.0.0.1:7311", "/v1/sessions/s1/events?limit=80", "interactive", 800),
      800,
      "explicit short caller timeout must remain respected",
    );
    assert.equal(
      resolveEffectiveUnifloTimeoutMs("http://pocket.example.com", "/v1/sessions/s1/events?limit=80", "interactive", 5_000),
      5_000,
      "non-loopback endpoints preserve default 5s timeout",
    );

    // Local loopback server: background usage/list paths take 180ms each, while interactive /events serves 2 MiB JSON pages
    const page2MiB = buildUnifloPagePayload(2 * 1024 * 1024);
    const bgSmall = Buffer.from(JSON.stringify({ rows: [{ key: "model-a", steps: 12 }], totals: { steps: 12 } }));
    const server = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.includes("/events")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(page2MiB);
        return;
      }
      const timer = setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(bgSmall);
      }, 180);
      timer.unref?.();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.close();
      defaultUnifloWorkerPool.drainIdle();
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const sharedInteractiveSem = new BoundedUnifloSemaphore(6);

    // Warm ALL resident worker slots first so neither worker cold-spawns on slow Windows CI runners during the timed burst
    await Promise.all(
      Array.from({ length: UNIFLO_JSON_WORKER_POOL_MAX }, (_, i) =>
        getUnifloJson(baseUrl, `/v1/sessions/warmup-${i}/events?limit=80`, sharedInteractiveSem, { timeoutMs: 5_000 }),
      ),
    );

    // Flood 50 concurrent background polls (even passing sharedInteractiveSem + default priority, mirroring UnifloAdapter.usage/sessionUsage/refreshOnce!)
    const bgPaths = Array.from({ length: 50 }, (_, i) =>
      i % 3 === 0
        ? `/v1/sessions/agent-${i}/usage`
        : i % 3 === 1
          ? `/v1/usage?q=agent-${i}&group_by=model`
          : `/v1/sessions?limit=300&q=is:root`,
    );
    const bgStartedAt = performance.now();
    const bgAll = Promise.all(
      bgPaths.map((p) => getUnifloJson(baseUrl, p, sharedInteractiveSem, { timeoutMs: 10_000 })),
    );

    // Immediately fire 6 concurrent interactive session.events (3 initial + 3 `before` pagination, each 2 MiB!)
    const hist = monitorEventLoopDelay({ resolution: 5 });
    hist.enable();
    const intStart = performance.now();
    const interactiveResults = await Promise.all([
      getUnifloJson(baseUrl, "/v1/sessions/s1/events?limit=80", sharedInteractiveSem, { timeoutMs: 5_000, priority: "interactive" }),
      getUnifloJson(baseUrl, "/v1/sessions/s2/events?limit=80", sharedInteractiveSem, { timeoutMs: 5_000, priority: "interactive" }),
      getUnifloJson(baseUrl, "/v1/sessions/s3/events?limit=80", sharedInteractiveSem, { timeoutMs: 5_000, priority: "interactive" }),
      getUnifloJson(baseUrl, "/v1/sessions/s1/events?limit=80&before=120", sharedInteractiveSem, { timeoutMs: 5_000, priority: "interactive" }),
      getUnifloJson(baseUrl, "/v1/sessions/s2/events?limit=80&before=240", sharedInteractiveSem, { timeoutMs: 5_000, priority: "interactive" }),
      getUnifloJson(baseUrl, "/v1/sessions/s3/events?limit=80&before=360", sharedInteractiveSem, { timeoutMs: 5_000, priority: "interactive" }),
    ]) as Array<{ events: unknown[]; hasMore: boolean }>;
    const interactiveElapsedMs = performance.now() - intStart;
    hist.disable();

    // All 6 interactive initial + before pagination pages MUST succeed cleanly well BEFORE the 50 slow background requests drain
    assert.equal(interactiveResults.length, 6);
    for (const page of interactiveResults) {
      assert.equal(page.hasMore, true);
      assert.ok(page.events.length > 100);
    }
    assert.ok(
      interactiveElapsedMs < 1_500,
      `interactive 6x2MiB session.events must not queue behind 50 slow background polls (took ${interactiveElapsedMs.toFixed(1)}ms)`,
    );
    const maxLagMs = hist.max / 1e6;
    assert.ok(maxLagMs < 100, `main-thread max event-loop lag exceeded budget under 50 bg + 6x2MiB: ${maxLagMs.toFixed(1)}ms`);

    const bgResults = await bgAll;
    const bgElapsedMs = performance.now() - bgStartedAt;
    assert.equal(bgResults.length, 50);
    // 50 requests * 180ms / 3 background slots ~= 3000ms -> proves background gate stayed strictly bounded at 3 and interactive finished far earlier!
    assert.ok(
      interactiveElapsedMs < bgElapsedMs / 2,
      `expected interactive (${interactiveElapsedMs.toFixed(0)}ms) to finish well before 50-request background wave (${bgElapsedMs.toFixed(0)}ms)`,
    );
  });

  test("T-028 end-to-end Host offline loopback: Relay blackholed + 50 background agent.usage RPCs never fail interactive session.events initial/before", async (t) => {
    defaultUnifloWorkerPool.drainIdle();
    const home = mkdtempSync(join(tmpdir(), "host-offline-loopback-"));
    const prevHome = process.env.HERDR_POCKET_HOME;
    process.env.HERDR_POCKET_HOME = home;
    writeFileSync(join(home, "config.json"), "{}");

    // Local loopback Uniflo server with realistic 1 MiB event pages + slow 150ms usage responses
    const page1MiB = buildUnifloPagePayload(1024 * 1024);
    const parsedPage = JSON.parse(page1MiB.toString("utf8")) as { events: Array<Record<string, unknown>> };
    const initialBody = Buffer.from(JSON.stringify({ events: parsedPage.events, next_before: "cursor-page-2" }), "utf8");
    const olderBody = Buffer.from(JSON.stringify({ events: parsedPage.events.slice(0, 600), next_before: null }), "utf8");
    const usageBody = Buffer.from(JSON.stringify({ totals: { steps: 10, input: 1000, output: 500 }, turns: [], steps: [] }));

    const unifloSrv = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.includes("/events")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(url.includes("before=") ? olderBody : initialBody);
        return;
      }
      if (url.includes("/usage")) {
        const timer = setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(usageBody);
        }, 150);
        timer.unref?.();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
    });
    await new Promise<void>((resolve) => unifloSrv.listen(0, "127.0.0.1", resolve));
    const unifloUrl = `http://127.0.0.1:${(unifloSrv.address() as { port: number }).port}`;

    // Relay intentionally points at unreachable blackhole port 9 (offline public network)
    const host = new Host({
      config: { deviceId: "local-mac", name: "local", token: "fixture-tok", server: "http://127.0.0.1:9" },
      autoStartUniflo: false,
      log() {},
    });
    host.uniflo.stop();
    host.uniflo = new UnifloAdapter(unifloUrl, "");
    t.after(() => {
      host.stop();
      unifloSrv.close();
      defaultUnifloWorkerPool.drainIdle();
      if (prevHome === undefined) delete process.env.HERDR_POCKET_HOME;
      else process.env.HERDR_POCKET_HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    });

    host.sources = ["hc", "uniflo"];
    host.agents = Array.from({ length: 50 }, (_, i): Agent => ({
      deviceId: "local-mac",
      source: "hc",
      key: `local-mac/hc:t${i}`,
      localId: `t${i}`,
      cwd: home,
      harness: "antigravity",
      sessionKey: `antigravity:sess-${i}`,
      programPid: 20_000 + i,
      status: "idle",
      where: "demo",
      title: `Agent ${i}`,
      preview: "",
      isShell: false,
      updatedAt: Date.now(),
    }));
    host.collect = () => host.agents;

    // Warm all resident worker slots on unrelated sessions (t48..t49) so Windows worker-thread cold startup
    // is excluded from the interactive preemption window while t0..t2 remain uncached for the timed burst.
    await Promise.all(
      Array.from({ length: UNIFLO_JSON_WORKER_POOL_MAX }, (_, i) =>
        host.callLocal("session.events", { agent: `local-mac/hc:t${48 + i}`, limit: 80 }),
      ),
    );
    const spawnsAfterWarmup = defaultUnifloWorkerPool.stats().spawns;

    // Launch 50 concurrent background agent.usage RPCs simultaneously
    const bgStart = performance.now();
    const bgUsage = Promise.all(
      host.agents.map((a) => host.callLocal("agent.usage", { agent: a.key, lite: true }).catch(() => null)),
    );

    // Concurrently execute interactive initial + before pagination session.events on 3 panes
    const hist = monitorEventLoopDelay({ resolution: 5 });
    hist.enable();
    const interactiveStart = performance.now();
    const pages = await Promise.all([
      host.callLocal("session.events", { agent: "local-mac/hc:t0", limit: 80 }),
      host.callLocal("session.events", { agent: "local-mac/hc:t1", limit: 80 }),
      host.callLocal("session.events", { agent: "local-mac/hc:t2", limit: 80 }),
      host.callLocal("session.events", { agent: "local-mac/hc:t0", limit: 80, before: "cursor-page-2" }),
      host.callLocal("session.events", { agent: "local-mac/hc:t1", limit: 80, before: "cursor-page-2" }),
      host.callLocal("session.events", { agent: "local-mac/hc:t2", limit: 80, before: "cursor-page-2" }),
    ]) as Array<{ events: unknown[]; more: boolean; nextBefore: string | null }>;
    const interactiveMs = performance.now() - interactiveStart;
    hist.disable();

    for (const page of pages.slice(0, 3)) {
      assert.ok(page.events.length > 0);
      assert.equal(page.more, true);
      assert.ok(typeof page.nextBefore === "string" && page.nextBefore.length > 0);
    }
    for (const page of pages.slice(3)) {
      assert.ok(page.events.length > 0);
      assert.ok(page.more === false || typeof page.nextBefore === "string");
    }

    const usageDone = await bgUsage;
    const bgElapsedMs = performance.now() - bgStart;
    assert.equal(usageDone.length, 50);
    assert.equal(
      defaultUnifloWorkerPool.stats().spawns,
      spawnsAfterWarmup,
      "warm Host E2E burst must reuse resident workers with 0 new spawns",
    );
    // Relative preemption invariant (CI runner speed-independent): interactive 6-pane pagination
    // must complete in under half the 50-request background wave (>= 2550ms across 3 background slots).
    assert.ok(
      interactiveMs < bgElapsedMs / 2,
      `interactive Host session.events (${interactiveMs.toFixed(0)}ms) must preempt 50 bg agent.usage (${bgElapsedMs.toFixed(0)}ms)`,
    );
    // Warm-pool absolute ceiling (still rejects queueing behind the >=2550ms background wave).
    assert.ok(
      interactiveMs < 2_500,
      `interactive Host session.events took too long under 50 bg agent.usage: ${interactiveMs.toFixed(0)}ms`,
    );
    assert.ok(hist.max / 1e6 < 120, `main-thread max lag exceeded budget in Host E2E: ${(hist.max / 1e6).toFixed(1)}ms`);
  });
});
