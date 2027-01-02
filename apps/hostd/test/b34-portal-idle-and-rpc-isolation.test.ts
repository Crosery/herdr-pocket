import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { hostCapabilities, type Agent, type ClientFrame } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { FOREGROUND_INTERACTIVE_RPCS, HostLoadController } from "../src/hostBackpressure.ts";
import { HotRead } from "../src/hotRead.ts";
import { RevisionHotCache } from "../src/hotReadCache.ts";
import {
  CdpPoolIdleSupervisor,
  CdpSessionIdleController,
  collectPortalRuntimeStats,
  PORTAL_INTERNAL_LIFECYCLE_CDP_METHODS,
} from "../src/portal/cdpIdleLifecycle.ts";
import { CdpBrowserPool, CdpSession } from "../src/portal/cdpBrowser.ts";
import {
  AdaptiveBackoffScheduler,
  HOST_SLOW_RPC_EXCLUDED_METHODS,
  HostRpcPerfTracker,
  ProbeConcurrencyGate,
} from "../src/rpcProbeIsolation.ts";
import { collectHostResourcePulse, startHostTelemetry } from "../src/sysTelemetry.ts";
import { clearUsageCachesForTest } from "../src/usage.ts";
import { WebSocket } from "ws";

const SHORT_FREEZE_GRACE_MS = 25;
const SHORT_SHUTDOWN_MS = 45;
const WAIT_PAST_FREEZE_MS = 60;
const WAIT_PAST_SHUTDOWN_MS = 85;
const SHORT_TTL_MS = 20;
const WAIT_PAST_TTL_MS = 35;
const SWR_STALE_WINDOW_MS = 60_000;
const SWR_SHORT_WAIT_BUDGET_MS = 30;
const SLOW_PROBE_LATENCY_MS = 180;
const SWR_FAST_CEILING_MS = 100;
const GATE_MAX_CONCURRENT = 2;
const GATE_TOTAL_PROBES = 6;
const GATE_WORK_MS = 20;
const GATE_YIELD_MS = 10;
const GATE_MAX_YIELDS = 3;
const BACKOFF_BASE_MS = 15;
const BACKOFF_MAX_MS = 60;
const BACKOFF_FACTOR = 2;
const TELEMETRY_PULSE_INTERVAL_MS = 35;
const TELEMETRY_WAIT_MS = 95;
const RPC_SLOW_THRESHOLD_MS = 50;
const RPC_SAMPLE_FAST_MS = 12;
const RPC_SAMPLE_SLOW_MS = 125;
const RPC_SAMPLE_EXCLUDED_MS = 4_000;
const HIGH_LAG_MS = 2_000;
const HOST_WARN_LAG_MS = 400;
const HOST_CRITICAL_LAG_MS = 1_500;
const WAIT_BG_SETTLE_MS = 250;
const CACHE_MAX_ENTRIES = 16;
const CLOCK_STEP_EXPIRED_MS = 5_000;
const CACHE_TTL_MS = 1_000;

function pauseFor(durationMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, durationMs);
    timer.unref?.();
  });
}

function makeFixtureAgent(localId: string, sessionKey: string): Agent {
  return {
    key: `host-b34/hc:${localId}`,
    deviceId: "host-b34",
    source: "hc",
    localId,
    harness: "codex",
    name: `agent-${localId}`,
    title: `agent-${localId}`,
    cwd: "/workspace/demo",
    status: "idle",
    isShell: false,
    updatedAt: Date.now(),
    sessionKey,
    turn: 1,
  };
}

describe("b34 portal-chrome idle lifecycle (freeze + viewer/command-gated shutdown)", () => {
  test("unwatched session freezes after grace and triggers pool shutdown even while sessions remain open", async () => {
    const lifecycleCalls: Array<"frozen" | "active"> = [];
    let shutdownCount = 0;
    let browserAlive = true;

    let sessionCtrl!: CdpSessionIdleController;
    const supervisor = new CdpPoolIdleSupervisor({
      idleShutdownMs: SHORT_SHUTDOWN_MS,
      readActivity: () => ({
        hasRunningBrowser: browserAlive,
        attachedExternalCef: false,
        totalViewers: sessionCtrl.viewerCount,
        totalActiveCommands: sessionCtrl.activeCommandCount,
      }),
      onIdleShutdown: () => {
        shutdownCount += 1;
        browserAlive = false;
      },
    });

    sessionCtrl = new CdpSessionIdleController({
      freezeGraceMs: SHORT_FREEZE_GRACE_MS,
      setLifecycleState: (state) => {
        lifecycleCalls.push(state);
      },
      onActivityChange: () => supervisor.reconcile(),
    });

    try {
      sessionCtrl.armIfIdle();
      assert.equal(supervisor.isArmed(), true, "idle session with 0 viewers and 0 commands must arm pool shutdown");
      await pauseFor(WAIT_PAST_FREEZE_MS);
      assert.equal(sessionCtrl.isFrozen(), true, "unwatched session must freeze after grace window");
      assert.deepEqual(lifecycleCalls, ["frozen"]);

      // Internal housekeeping CDP calls must not wake a frozen session or cancel shutdown.
      for (const method of PORTAL_INTERNAL_LIFECYCLE_CDP_METHODS) {
        const end = sessionCtrl.beginCommand(method);
        end();
      }
      assert.equal(sessionCtrl.isFrozen(), true, "internal lifecycle CDP calls must not wake frozen tab");

      await pauseFor(WAIT_PAST_SHUTDOWN_MS);
      assert.equal(shutdownCount, 1, "pool idle shutdown must fire even when sessions remain open with 0 viewers/commands");
    } finally {
      sessionCtrl.dispose();
      supervisor.dispose();
    }
  });

  test("active viewer or active AI browser command wakes frozen tab and blocks pool idle shutdown", async () => {
    const lifecycleCalls: Array<"frozen" | "active"> = [];
    let shutdownCount = 0;
    const browserAlive = true;

    let sessionCtrl!: CdpSessionIdleController;
    const supervisor = new CdpPoolIdleSupervisor({
      idleShutdownMs: SHORT_SHUTDOWN_MS,
      readActivity: () => ({
        hasRunningBrowser: browserAlive,
        attachedExternalCef: false,
        totalViewers: sessionCtrl.viewerCount,
        totalActiveCommands: sessionCtrl.activeCommandCount,
      }),
      onIdleShutdown: () => {
        shutdownCount += 1;
      },
    });

    sessionCtrl = new CdpSessionIdleController({
      freezeGraceMs: SHORT_FREEZE_GRACE_MS,
      setLifecycleState: (state) => {
        lifecycleCalls.push(state);
      },
      onActivityChange: () => supervisor.reconcile(),
    });

    try {
      // Force frozen state first, then verify viewer attach wakes immediately and disarms shutdown.
      sessionCtrl.freezeNow();
      assert.equal(sessionCtrl.isFrozen(), true);
      sessionCtrl.onViewerCountChanged(1);
      assert.equal(sessionCtrl.isFrozen(), false);
      assert.deepEqual(lifecycleCalls, ["frozen", "active"]);
      assert.equal(supervisor.isArmed(), false);

      await pauseFor(WAIT_PAST_SHUTDOWN_MS);
      assert.equal(shutdownCount, 0, "active viewer must block idle shutdown");

      // Viewer detaches while an AI command is still running -> command must keep tab active & block shutdown.
      const endAiCmd = sessionCtrl.beginCommand("Runtime.evaluate");
      sessionCtrl.onViewerCountChanged(0);
      assert.equal(supervisor.isArmed(), false, "in-flight AI command must block idle shutdown");
      await pauseFor(WAIT_PAST_SHUTDOWN_MS);
      assert.equal(shutdownCount, 0, "active AI command must prevent idle shutdown");
      assert.equal(sessionCtrl.isFrozen(), false, "active AI command must prevent freeze");

      // Once AI command finishes with 0 viewers, both freeze and pool shutdown arm and fire.
      endAiCmd();
      assert.equal(supervisor.isArmed(), true);
      await pauseFor(WAIT_PAST_FREEZE_MS + WAIT_PAST_SHUTDOWN_MS);
      assert.equal(sessionCtrl.isFrozen(), true);
      assert.equal(shutdownCount, 1);
    } finally {
      sessionCtrl.dispose();
      supervisor.dispose();
    }
  });

  test("externally attached Desktop CEF browser is never shut down by hostd idle supervisor", async () => {
    let shutdownCount = 0;
    const supervisor = new CdpPoolIdleSupervisor({
      idleShutdownMs: SHORT_SHUTDOWN_MS,
      readActivity: () => ({
        hasRunningBrowser: true,
        attachedExternalCef: true,
        totalViewers: 0,
        totalActiveCommands: 0,
      }),
      onIdleShutdown: () => {
        shutdownCount += 1;
      },
    });
    try {
      supervisor.reconcile();
      assert.equal(supervisor.isArmed(), false);
      await pauseFor(WAIT_PAST_SHUTDOWN_MS);
      assert.equal(shutdownCount, 0);
    } finally {
      supervisor.dispose();
    }
  });

  test("CdpBrowserPool + CdpSession exposes live runtime stats and wires viewer/command activity into pool shutdown", async () => {
    const pool = new CdpBrowserPool(undefined, { idleShutdownMs: SHORT_SHUTDOWN_MS });
    const session = new CdpSession("portal-idle-1", "target-1", "https://pocket.example.com");
    const sentCdp: Array<{ method: string; params: Record<string, unknown> }> = [];
    let closeAllCalled = 0;

    // Attach a minimal mock open WebSocket so CdpSession.cdp() sends frames cleanly without spawning Chrome.
    const fakeWs = {
      readyState: WebSocket.OPEN,
      send(raw: string) {
        const parsed = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
        sentCdp.push({ method: parsed.method, params: parsed.params });
        // Resolve pending request immediately so CDP promises settle deterministically.
        const pendingMap = (session as unknown as { pending: Map<number, { resolve: (v: unknown) => void; timer: NodeJS.Timeout }> }).pending;
        const entry = pendingMap.get(parsed.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingMap.delete(parsed.id);
          entry.resolve({});
        }
      },
      close() {},
    };
    (session as unknown as { ws: unknown }).ws = fakeWs;
    (pool as unknown as { browserProc: { exitCode: null; killed: false; kill: () => void } }).browserProc = {
      exitCode: null,
      killed: false,
      kill() {},
    };
    const origCloseAll = pool.closeAll.bind(pool);
    pool.closeAll = () => {
      closeAllCalled += 1;
      origCloseAll();
    };

    try {
      (pool as unknown as { registerSession: (id: string, s: CdpSession) => void }).registerSession("portal-idle-1", session);
      assert.deepEqual(pool.getRuntimeStats(), {
        portalSessions: 1,
        portalActiveViewers: 0,
        portalFrozenSessions: 0,
        portalActiveCommands: 0,
        portalBrowserAlive: true,
      });

      // Attaching viewer updates stats & disarms shutdown; detaching re-arms shutdown.
      const unsub = session.onFrame(() => {});
      assert.equal(pool.getRuntimeStats().portalActiveViewers, 1);
      await pauseFor(WAIT_PAST_SHUTDOWN_MS);
      assert.equal(closeAllCalled, 0, "live viewer on CdpSession must keep pool alive");

      // Active AI command blocks shutdown even after viewer detaches.
      const endCmd = session.beginAiCommand();
      unsub();
      assert.equal(pool.getRuntimeStats().portalActiveViewers, 0);
      assert.equal(pool.getRuntimeStats().portalActiveCommands, 1);
      await pauseFor(WAIT_PAST_SHUTDOWN_MS);
      assert.equal(closeAllCalled, 0, "active AI command on CdpSession must keep pool alive");

      // Freeze directly via controller, verify CDP Page.setWebLifecycleState("frozen") is sent and reflected in stats.
      endCmd();
      (session as unknown as { idleCtrl: CdpSessionIdleController }).idleCtrl.freezeNow();
      assert.equal(pool.getRuntimeStats().portalFrozenSessions, 1);
      assert.ok(
        sentCdp.some((m) => m.method === "Page.setWebLifecycleState" && m.params.state === "frozen"),
        "expected CDP Page.setWebLifecycleState(frozen)",
      );

      // Re-attaching a viewer wakes the tab immediately via Page.setWebLifecycleState("active").
      const unsub2 = session.onFrame(() => {});
      assert.equal(pool.getRuntimeStats().portalFrozenSessions, 0);
      assert.ok(
        sentCdp.some((m) => m.method === "Page.setWebLifecycleState" && m.params.state === "active"),
        "expected CDP Page.setWebLifecycleState(active) on viewer attach",
      );

      // Detach final viewer -> pool shuts down cleanly after idleShutdownMs.
      unsub2();
      await pauseFor(WAIT_PAST_SHUTDOWN_MS);
      assert.equal(closeAllCalled, 1, "idle pool must shut down once all viewers & commands finish");
      assert.equal(pool.getRuntimeStats().portalSessions, 0);
    } finally {
      pool.closeAll();
    }
  });
});

describe("b34 hostd RPC isolation: SWR, single-flight dedup, bounded probe gate & adaptive backoff", () => {
  test("HotRead.getSwr serves expired stale value immediately while coalescing one background refresh", async () => {
    const cache = new HotRead<string>(SHORT_TTL_MS);
    let loads = 0;

    // Initial cold load coalesces concurrent callers.
    const [a, b] = await Promise.all([
      cache.getSwr("k1", async () => {
        loads += 1;
        await pauseFor(GATE_WORK_MS);
        return `v${loads}`;
      }),
      cache.getSwr("k1", async () => {
        loads += 1;
        return `v${loads}`;
      }),
    ]);
    assert.equal(a, "v1");
    assert.equal(b, "v1");
    assert.equal(loads, 1);

    // Expire TTL, then issue two concurrent SWR calls with a controlled deferred probe -> both return stale v1 immediately.
    await pauseFor(WAIT_PAST_TTL_MS);
    let releaseBg!: () => void;
    const bgGate = new Promise<void>((resolve) => {
      releaseBg = resolve;
    });
    const t0 = performance.now();
    const slowLoader = async () => {
      loads += 1;
      await bgGate;
      return `v${loads}`;
    };
    const [s1, s2] = await Promise.all([
      cache.getSwr("k1", slowLoader, { staleMaxAgeMs: SWR_STALE_WINDOW_MS }),
      cache.getSwr("k1", slowLoader, { staleMaxAgeMs: SWR_STALE_WINDOW_MS }),
    ]);
    const elapsedMs = performance.now() - t0;
    assert.equal(s1, "v1");
    assert.equal(s2, "v1");
    assert.ok(elapsedMs < SWR_FAST_CEILING_MS, `expected immediate SWR return (<${SWR_FAST_CEILING_MS}ms), got ${elapsedMs}ms`);
    assert.equal(loads, 2, "background SWR refresh must coalesce to 1 single-flight load");

    // Release background load and yield microtasks -> next read gets fresh v2 within TTL without extra reload.
    releaseBg();
    await pauseFor(GATE_YIELD_MS);
    const fresh = await cache.getSwr("k1", slowLoader, { staleMaxAgeMs: SWR_STALE_WINDOW_MS });
    assert.equal(fresh, "v2");
    assert.equal(loads, 2);

    // Explicit drop() clears stale value and forces fresh load.
    cache.drop("k1");
    const afterDrop = await cache.getSwr("k1", async () => {
      loads += 1;
      return `v${loads}`;
    });
    assert.equal(afterDrop, "v3");
    assert.equal(loads, 3);
  });

  test("RevisionHotCache SWR returns fast revision updates fresh and degrades slow probes within bounded wait", async () => {
    let nowMs = CACHE_TTL_MS;
    const cache = new RevisionHotCache<string>({ maxEntries: CACHE_MAX_ENTRIES, now: () => nowMs });
    let calls = 0;

    const first = await cache.getOrLoad(
      "usage:a1",
      { revision: "r1", ttlMs: CACHE_TTL_MS, staleWhileRevalidateMs: SWR_STALE_WINDOW_MS, swrWaitMs: SWR_SHORT_WAIT_BUDGET_MS },
      async () => {
        calls += 1;
        return "rev1-data";
      },
    );
    assert.equal(first, "rev1-data");

    // Fast revision bump completes well within wait budget -> returns fresh data immediately.
    const fastBump = await cache.getOrLoad(
      "usage:a1",
      { revision: "r2", ttlMs: CACHE_TTL_MS, staleWhileRevalidateMs: SWR_STALE_WINDOW_MS, swrWaitMs: SWR_SHORT_WAIT_BUDGET_MS },
      async () => {
        calls += 1;
        return "rev2-fresh";
      },
    );
    assert.equal(fastBump, "rev2-fresh");

    // Slow revision bump exceeds wait budget -> returns rev2-fresh immediately while background refresh updates cache.
    const t0 = performance.now();
    const slowBump = await cache.getOrLoad(
      "usage:a1",
      { revision: "r3", ttlMs: CACHE_TTL_MS, staleWhileRevalidateMs: SWR_STALE_WINDOW_MS, swrWaitMs: SWR_SHORT_WAIT_BUDGET_MS },
      async () => {
        calls += 1;
        await pauseFor(SLOW_PROBE_LATENCY_MS);
        return "rev3-after-slow";
      },
    );
    const elapsedMs = performance.now() - t0;
    assert.equal(slowBump, "rev2-fresh");
    assert.ok(elapsedMs < SWR_FAST_CEILING_MS, `expected bounded SWR wait (<${SWR_FAST_CEILING_MS}ms), got ${elapsedMs}ms`);

    await pauseFor(WAIT_BG_SETTLE_MS);
    const warmed = await cache.getOrLoad(
      "usage:a1",
      { revision: "r3", ttlMs: CACHE_TTL_MS, staleWhileRevalidateMs: SWR_STALE_WINDOW_MS, swrWaitMs: SWR_SHORT_WAIT_BUDGET_MS },
      async () => {
        calls += 1;
        return "should-not-reload";
      },
    );
    assert.equal(warmed, "rev3-after-slow");
    assert.equal(calls, 3);

    // TTL expiry on unchanged revision returns immediately (0ms) even with slow loader.
    nowMs += CLOCK_STEP_EXPIRED_MS;
    const tExp = performance.now();
    const expiredSwr = await cache.getOrLoad(
      "usage:a1",
      { revision: "r3", ttlMs: CACHE_TTL_MS, staleWhileRevalidateMs: SWR_STALE_WINDOW_MS, swrWaitMs: SWR_SHORT_WAIT_BUDGET_MS },
      async () => {
        calls += 1;
        await pauseFor(SLOW_PROBE_LATENCY_MS);
        return "rev3-refreshed";
      },
    );
    assert.equal(expiredSwr, "rev3-after-slow");
    assert.ok(performance.now() - tExp < SWR_FAST_CEILING_MS);
    await pauseFor(WAIT_BG_SETTLE_MS);
  });

  test("ProbeConcurrencyGate caps concurrent heavy probes, prioritizes high over background, and yields under foreground load", async () => {
    const loadCtrl = new HostLoadController({ warnLagMs: HOST_WARN_LAG_MS, criticalLagMs: HOST_CRITICAL_LAG_MS });
    const gate = new ProbeConcurrencyGate(GATE_MAX_CONCURRENT, {
      yieldMs: GATE_YIELD_MS,
      maxYields: GATE_MAX_YIELDS,
      readPressure: () => ({ pressure: loadCtrl.pressure, foregroundRpcs: loadCtrl.foregroundRpcs }),
    });

    const order: string[] = [];
    const endFg = loadCtrl.beginForegroundRpc();
    loadCtrl.observeLag(HIGH_LAG_MS);

    const bgProbe = gate.run(async () => {
      order.push("bg");
      await pauseFor(GATE_WORK_MS);
      return "bg";
    }, "background");
    const highProbe = gate.run(async () => {
      order.push("high");
      await pauseFor(GATE_WORK_MS);
      return "high";
    }, "high");

    const results = await Promise.all([bgProbe, highProbe]);
    endFg();
    assert.deepEqual(results, ["bg", "high"]);
    assert.equal(order[0], "high", "high-priority interactive probe must run ahead of yielded background probe");

    // Burst of probes never exceeds maxConcurrent.
    await Promise.all(
      Array.from({ length: GATE_TOTAL_PROBES }, () =>
        gate.run(async () => {
          await pauseFor(GATE_WORK_MS);
        }, "high"),
      ),
    );
    assert.ok(gate.peakConcurrency <= GATE_MAX_CONCURRENT, `peak concurrency ${gate.peakConcurrency} exceeded cap ${GATE_MAX_CONCURRENT}`);
  });

  test("AdaptiveBackoffScheduler coalesces concurrent refreshes, backs off on idle ticks, resets on events, and defers under lag", async () => {
    let runs = 0;
    let changed = false;
    let deferred = false;
    const scheduler = new AdaptiveBackoffScheduler({
      baseMs: BACKOFF_BASE_MS,
      maxMs: BACKOFF_MAX_MS,
      backoffFactor: BACKOFF_FACTOR,
      shouldDefer: () => deferred,
      run: async () => {
        runs += 1;
        await pauseFor(GATE_WORK_MS);
        return changed;
      },
    });

    try {
      // Single-flight coalescing.
      await Promise.all([scheduler.refreshNow(), scheduler.refreshNow(), scheduler.refreshNow()]);
      assert.equal(runs, 1);
      assert.equal(scheduler.delayMs, BACKOFF_BASE_MS * BACKOFF_FACTOR);

      // Second unchanged run backs off further up to maxMs.
      await scheduler.refreshNow();
      assert.equal(scheduler.delayMs, BACKOFF_MAX_MS);

      // Topology change resets delay back to baseMs.
      scheduler.notifyEvent();
      assert.equal(scheduler.delayMs, BACKOFF_BASE_MS);

      // Deferred ticks skip execution cleanly while backing off.
      deferred = true;
      const runsBeforeDefer = runs;
      scheduler.start();
      await pauseFor(BACKOFF_MAX_MS);
      assert.equal(runs, runsBeforeDefer, "deferred scheduler must not invoke heavy probe under pressure");
    } finally {
      scheduler.stop();
    }
  });

  test("Host foreground priority includes acp.prompt and terminal.send; Host SWR keeps agent.usage fast under slow probe", async (t: TestContext) => {
    assert.equal(FOREGROUND_INTERACTIVE_RPCS.has("acp.prompt"), true);
    assert.equal(FOREGROUND_INTERACTIVE_RPCS.has("terminal.send"), true);

    clearUsageCachesForTest();
    const h = new Host({
      autoStartUniflo: false,
      log() {},
      config: { deviceId: "host-b34", name: "host-b34", server: "https://pocket.example.com", token: "fixture" },
    });
    t.after(() => {
      h.stop();
      clearUsageCachesForTest();
    });

    const a1 = makeFixtureAgent("t1", "codex:s1");
    h["agents"] = [a1];
    h["publish"] = () => {};
    h.sources = ["uniflo"];
    h.uniflo.live = true;

    let usageProbes = 0;
    let slowMode = false;
    h.uniflo.sessionUsage = async () => {
      usageProbes += 1;
      if (slowMode) await pauseFor(SLOW_PROBE_LATENCY_MS);
      return {
        turns: h["agents"][0]!.turn ?? 1,
        steps: 1,
        prompts: 1,
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        costUsd: 0.01,
        unpricedSteps: 0,
        model: "gpt-5.4",
        models: [],
      };
    };
    h.uniflo.usage = async () => ({
      rows: [],
      total: { key: "total", label: "total", sessions: 1, turns: 1, steps: 1, prompts: 1, input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.01, unpricedSteps: 0 },
    });

    // Warm cache.
    const initial = await h["handlers"]["agent.usage"]({ agent: a1.key, lite: true }, "v1");
    assert.equal(initial.session?.turns, 1);
    assert.equal(usageProbes, 1);

    // Simulate elevated event-loop lag + slow probe + turn revision bump: SWR serves immediately without stalling.
    h["loadCtrl"].observeLag(HIGH_LAG_MS);
    slowMode = true;
    h["agents"] = [{ ...a1, turn: 2 }];
    const t0 = performance.now();
    const [r1, r2] = await Promise.all([
      h["handlers"]["agent.usage"]({ agent: a1.key, lite: true }, "v1"),
      h["handlers"]["agent.usage"]({ agent: a1.key, lite: true }, "v2"),
    ]);
    const elapsedMs = performance.now() - t0;
    assert.equal(r1.session?.turns, 1, "expected immediate SWR cached response under elevated lag");
    assert.equal(r2.session?.turns, 1);
    assert.ok(elapsedMs < SWR_FAST_CEILING_MS, `expected fast SWR under slow probe, got ${elapsedMs}ms`);
    assert.equal(usageProbes, 2, "concurrent SWR callers must coalesce to 1 background probe");

    await pauseFor(WAIT_BG_SETTLE_MS);
  });
});

describe("b34 hostd capabilities & telemetry (serverMigration + perf.host_rpc + portal pulse)", () => {
  test("Host hello advertises capabilities.serverMigration === true and survives protocol hostCapabilities()", (t: TestContext) => {
    const h = new Host({
      autoStartUniflo: false,
      log() {},
      config: { deviceId: "host-mig", name: "host-mig", server: "https://pocket.example.com", token: "fixture" },
    });
    t.after(() => h.stop());

    const sent: ClientFrame[] = [];
    (h as unknown as { send: (frame: ClientFrame) => void }).send = (frame) => {
      sent.push(frame);
    };
    (h as unknown as { hello: () => void }).hello();

    const helloFrame = sent.find((f): f is Extract<ClientFrame, { type: "hello" }> => f.type === "hello");
    assert.ok(helloFrame, "expected hostd hello frame");
    assert.equal(helloFrame.capabilities?.serverMigration, true);
    assert.equal(hostCapabilities(helloFrame.capabilities)?.serverMigration, true);
  });

  test("HostRpcPerfTracker emits perf.host_rpc for slow RPCs, skips excluded long methods, and drains into sys.host_pulse with portal stats", async () => {
    const slowEvents: Array<{ msg: string; data: Record<string, unknown> }> = [];
    const tracker = new HostRpcPerfTracker({
      warnMs: RPC_SLOW_THRESHOLD_MS,
      emitSlow: (msg, data) => slowEvents.push({ msg, data }),
    });

    tracker.record({ method: "agent.usage", ms: RPC_SAMPLE_FAST_MS, ok: true, pressure: "normal", fgRpcs: 0 });
    tracker.record({ method: "session.events", ms: RPC_SAMPLE_SLOW_MS, ok: true, pressure: "elevated", fgRpcs: 1 });
    for (const excluded of HOST_SLOW_RPC_EXCLUDED_METHODS) {
      tracker.record({ method: excluded, ms: RPC_SAMPLE_EXCLUDED_MS, ok: true, pressure: "normal", fgRpcs: 1 });
    }

    assert.equal(slowEvents.length, 1);
    assert.equal(slowEvents[0]!.data.method, "session.events");
    assert.equal(slowEvents[0]!.data.ms, RPC_SAMPLE_SLOW_MS);
    assert.equal(slowEvents[0]!.data.pressure, "elevated");

    const portalStats = collectPortalRuntimeStats(
      [
        { closed: false, getIdleStats: () => ({ viewers: 1, activeCommands: 0, frozen: false }) },
        { closed: false, getIdleStats: () => ({ viewers: 0, activeCommands: 0, frozen: true }) },
        { closed: true, getIdleStats: () => ({ viewers: 1, activeCommands: 1, frozen: false }) },
      ],
      true,
    );
    assert.deepEqual(portalStats, {
      portalSessions: 2,
      portalActiveViewers: 1,
      portalFrozenSessions: 1,
      portalActiveCommands: 0,
      portalBrowserAlive: true,
    });

    const pulseEvents: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const stop = startHostTelemetry(
      (_level, kind, _msg, data) => pulseEvents.push({ kind, data }),
      () => ({
        agentCount: 1,
        activeStreams: 0,
        directPeers: 0,
        portal: portalStats,
      }),
      TELEMETRY_PULSE_INTERVAL_MS,
      { drainRpcPulse: () => tracker.drainPulseSummary() },
    );
    try {
      await pauseFor(TELEMETRY_WAIT_MS);
      const pulse = pulseEvents.find((e) => e.kind === "sys.host_pulse");
      assert.ok(pulse, "expected sys.host_pulse event");
      assert.equal(pulse.data.portalSessions, 2);
      assert.equal(pulse.data.portalActiveViewers, 1);
      assert.equal(pulse.data.portalFrozenSessions, 1);
      assert.equal(pulse.data.portalBrowserAlive, true);
      assert.equal(pulse.data.slowRpcCount, 1);
      assert.ok((pulse.data.rpcCount as number) >= 2);
    } finally {
      stop();
    }

    const directPulse = collectHostResourcePulse({
      agentCount: 1,
      activeStreams: 0,
      directPeers: 0,
      portal: portalStats,
    });
    assert.equal(directPulse.portalFrozenSessions, 1);
  });
});
