/**
 * Permanent P0 Regression & Concurrency Hardening Suite for Hostd (`TICK-B8-MOBILE-LAG` Part 3):
 * 1. `HostMetricsSampler` enforces strict single-flight coalescing + `<= HOST_METRICS_TOTAL_BUDGET_MS`
 *    (2,000ms) wall-clock budget cap, returning partial CPU/memory/swap/battery/disk metrics gracefully
 *    when a slow macOS subprocess (`osascript`, `nvidia-smi`, or hung mount) stalls past the budget.
 * 2. `UnifloAdapter` enforces bounded FIFO concurrency semaphores (`UNIFLO_INTERACTIVE_MAX_CONCURRENCY`,
 *    `UNIFLO_BACKGROUND_MAX_CONCURRENCY`), bounded per-request timeout (`UNIFLO_GET_TIMEOUT_MS`), and
 *    single-flight `children()` deduplication so 56-agent bursts never head-of-line starve `:7311`.
 */
import assert from "node:assert/strict";
import http from "node:http";
import test, { describe } from "node:test";
import {
  HOST_METRICS_TOTAL_BUDGET_MS,
  HostMetricsSampler,
  type MetricsSources,
} from "../src/hostMetrics.ts";
import {
  UNIFLO_BACKGROUND_MAX_CONCURRENCY,
  UNIFLO_GET_TIMEOUT_MS,
  UNIFLO_INTERACTIVE_MAX_CONCURRENCY,
  UnifloAdapter,
} from "../src/uniflo.ts";

const MiB = 1024 * 1024;
const core = (user: number, idle: number) => ({
  model: "Apple M3 Max",
  speed: 3200,
  times: { user, idle, sys: 0, nice: 0, irq: 0 },
});

describe("P0 Hostd Bounded Budget & 56-Agent Concurrency Hardening", () => {
  test("HostMetricsSampler enforces single-flight and <= 2000ms wall-clock budget returning partial macOS CPU/memory/swap/battery under hung osascript", async () => {
    assert.ok(
      HOST_METRICS_TOTAL_BUDGET_MS > 0 && HOST_METRICS_TOTAL_BUDGET_MS <= 2_000,
      `HOST_METRICS_TOTAL_BUDGET_MS must be <= 2000ms (got ${HOST_METRICS_TOTAL_BUDGET_MS})`,
    );

    let cpuCalls = 0;
    let osascriptCalls = 0;
    let releaseHungOsascript!: () => void;
    const hungOsascript = new Promise<string>((resolve) => {
      releaseHungOsascript = () => resolve("3\n");
    });

    const BUDGET_TEST_MS = 180;
    const overrides: Partial<MetricsSources> = {
      platform: "darwin",
      home: "/Users/demo",
      cpus: () => [cpuCalls++ % 2 === 0 ? core(100, 100) : core(140, 160)],
      loadavg: () => [2.4, 2.1, 1.9],
      uptime: () => 12_345,
      totalmem: () => 64 * MiB,
      freemem: () => 10 * MiB,
      wait: async () => {},
      disk: async (p) => ({ device: p === "/" ? "root" : "home", bsize: 4096, blocks: 1000, bfree: 400, bavail: 350 }),
      run: async (cmd) => {
        if (cmd.endsWith("vm_stat")) {
          return "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 512.\nPages inactive: 1024.\n";
        }
        if (cmd.endsWith("sysctl")) {
          return "total = 4096.00M  used = 1.00G  free = 3096.00M  (encrypted)";
        }
        if (cmd.endsWith("pmset")) {
          return " -InternalBattery-0\t91%; discharging";
        }
        if (cmd.endsWith("osascript")) {
          osascriptCalls += 1;
          return hungOsascript;
        }
        // nvidia-smi unavailable on macOS
        return "";
      },
    };

    const sampler = new HostMetricsSampler(overrides, { totalBudgetMs: BUDGET_TEST_MS });
    const startedAt = performance.now();

    // Fan out 64 concurrent callers simulating 56+ agents/viewers polling simultaneously.
    const results = await Promise.all(Array.from({ length: 64 }, () => sampler.read([])));
    const elapsedMs = performance.now() - startedAt;

    // 1. Single-flight coalescing: every caller gets the exact same cached snapshot & osascript ran strictly once!
    assert.ok(results.every((r) => r === results[0]), "all 64 concurrent callers must share 1 single-flight sample");
    assert.equal(osascriptCalls, 1, "single-flight must invoke hung osascript at most once");

    // 2. Bounded wall-clock duration: never hangs past the budget!
    assert.ok(
      elapsedMs < BUDGET_TEST_MS + 250,
      `sample must finish within bounded budget (~${BUDGET_TEST_MS}ms), elapsed=${Math.round(elapsedMs)}ms`,
    );

    // 3. Partial preservation: CPU, reclaimable memory, swap, battery & disks all returned despite hung osascript!
    const snap = results[0]!;
    assert.equal(snap.cpu.usagePct, 40);
    assert.equal(snap.memory.availableBytes, 16384 * (512 + 1024));
    assert.equal(snap.memory.swapTotalBytes, 4096 * MiB);
    assert.equal(snap.memory.swapUsedBytes, 1024 * MiB);
    assert.equal(snap.batteryPct, 91);
    assert.equal(snap.thermalState, undefined, "hung osascript thermalState must be omitted gracefully");
    assert.ok(snap.disks.length >= 1, "completed disks must still be returned");

    // 4. Late osascript resolution must NEVER mutate the already-returned snapshot!
    releaseHungOsascript();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(snap.thermalState, undefined, "late subprocess resolution must never mutate returned snapshot");
  });

  test("UnifloAdapter bounds concurrent :7311 traffic with interactive/background semaphores, timeout, and children() single-flight", async () => {
    assert.ok(UNIFLO_INTERACTIVE_MAX_CONCURRENCY >= 1 && UNIFLO_INTERACTIVE_MAX_CONCURRENCY <= 8);
    assert.ok(UNIFLO_BACKGROUND_MAX_CONCURRENCY >= 1 && UNIFLO_BACKGROUND_MAX_CONCURRENCY <= 4);
    assert.ok(UNIFLO_GET_TIMEOUT_MS > 0 && UNIFLO_GET_TIMEOUT_MS <= 6_000);

    let inFlight = 0;
    let peakInFlight = 0;
    let childrenHits = 0;
    let eventsHits = 0;

    const server = http.createServer((req, res) => {
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      const reply = (status: number, body: unknown, delayMs: number) => {
        setTimeout(() => {
          inFlight -= 1;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        }, delayMs);
      };

      if (url.pathname === "/v1/sessions" && url.searchParams.get("q")?.startsWith("parent:")) {
        childrenHits += 1;
        reply(200, [{ key: "claude:child-1", harness: "claude", parent: "claude:root-1", status: "idle", updated_at: 100 }], 25);
        return;
      }
      if (url.pathname.endsWith("/events")) {
        eventsHits += 1;
        reply(200, { events: [{ id: "e1", kind: "assistant_message", text: "ok", ts: 10 }], next_before: null }, 30);
        return;
      }
      if (url.pathname === "/v1/usage") {
        reply(200, { rows: [], totals: {} }, 30);
        return;
      }
      reply(200, {}, 0);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const uniflo = new UnifloAdapter(`http://127.0.0.1:${addr.port}`);

    try {
      // 1. 16 concurrent `children()` calls for the same parent coalesce single-flight into 1 HTTP request!
      const childBatches = await Promise.all(
        Array.from({ length: 16 }, () => uniflo.children("claude:root-1")),
      );
      assert.equal(childrenHits, 1, "16 concurrent children() calls for same parent must single-flight to 1 HTTP request");
      assert.equal(childBatches[0]!.length, 1);

      // 2. 24 distinct concurrent interactive `events()` calls strictly obey `UNIFLO_INTERACTIVE_MAX_CONCURRENCY`!
      peakInFlight = 0;
      const eventResults = await Promise.all(
        Array.from({ length: 24 }, (_, i) => uniflo.events(`claude:sess-${i}`, 40)),
      );
      assert.equal(eventResults.length, 24);
      assert.equal(eventsHits, 24);
      assert.ok(
        peakInFlight <= UNIFLO_INTERACTIVE_MAX_CONCURRENCY,
        `interactive burst peak concurrency (${peakInFlight}) must stay <= ${UNIFLO_INTERACTIVE_MAX_CONCURRENCY}`,
      );
    } finally {
      uniflo.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
