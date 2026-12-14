import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  EVENT_LOOP_HISTOGRAM_RESOLUTION_MS,
  shouldEnableEventLoopHistogram,
  startHostTelemetry,
} from "../src/sysTelemetry.ts";
import { OsCaptureDriver } from "../src/portal/osCapture.ts";
import { PortalManager } from "../src/portal/index.ts";

describe("Hostd Energy, Idle Wakeup & Portal Frame Cache Eviction (0328)", () => {
  it("disables high-frequency monitorEventLoopDelay while idle and re-enables at exact 20ms resolution when active", async () => {
    assert.equal(shouldEnableEventLoopHistogram({ activeStreams: 0, directPeers: 0 }), false);
    assert.equal(shouldEnableEventLoopHistogram({ activeStreams: 1, directPeers: 0 }), true);
    assert.equal(shouldEnableEventLoopHistogram({ activeStreams: 0, directPeers: 1 }), true);
    assert.equal(EVENT_LOOP_HISTOGRAM_RESOLUTION_MS, 20);

    let activeStreams = 0;
    let directPeers = 0;
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const stop = startHostTelemetry(
      (_level, kind, _msg, data) => events.push({ kind, data }),
      () => ({ agentCount: 4, activeStreams, directPeers }),
      40,
    );
    try {
      await new Promise((r) => setTimeout(r, 95));
      const idlePulses = events.filter((e) => e.kind === "sys.host_pulse");
      assert.ok(idlePulses.length >= 1, "expected idle sys.host_pulse");
      const firstIdle = idlePulses[0]!;
      assert.equal(firstIdle.data.elSampleMode, "idle");
      assert.equal(firstIdle.data.elResolutionMs, 0);
      assert.equal(typeof firstIdle.data.elMeanMs, "number");
      assert.equal(typeof firstIdle.data.elP99Ms, "number");
      assert.equal(typeof firstIdle.data.elMaxMs, "number");
      assert.equal(typeof firstIdle.data.elExcessP99Ms, "number");

      // Transition to active: next pulse arms histogram, subsequent pulse reports active 20ms stats.
      activeStreams = 2;
      await new Promise((r) => setTimeout(r, 140));
      const activePulses = events.filter(
        (e) => e.kind === "sys.host_pulse" && e.data.elSampleMode === "active",
      );
      assert.ok(activePulses.length >= 1, "expected active sys.host_pulse after activeStreams > 0");
      const activePulse = activePulses[activePulses.length - 1]!;
      assert.equal(activePulse.data.elResolutionMs, EVENT_LOOP_HISTOGRAM_RESOLUTION_MS);
      assert.ok((activePulse.data.elExcessP99Ms as number) >= 0);

      // Return to idle: disables histogram again.
      activeStreams = 0;
      directPeers = 0;
      const beforeReturn = events.length;
      await new Promise((r) => setTimeout(r, 140));
      const resumedIdle = events
        .slice(beforeReturn)
        .filter((e) => e.kind === "sys.host_pulse" && e.data.elSampleMode === "idle");
      assert.ok(resumedIdle.length >= 1, "must return to idle zero-wakeup sampling when streams drop to 0");
    } finally {
      stop();
    }
  });

  it("activates 20ms histogram immediately via notifyActivity() for sub-interval sessions and resists +24h Date.now() jumps", async (t) => {
    let activeStreams = 0;
    let wallMs = Date.now();
    let monoMs = 1_000;
    t.mock.method(Date, "now", () => wallMs);

    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    // Large pulse interval (120ms) simulates the production 60s pulse window.
    const telemetry = startHostTelemetry(
      (_level, kind, _msg, data) => events.push({ kind, data }),
      () => ({ agentCount: 2, activeStreams, directPeers: 0 }),
      120,
      { monotonicNowMs: () => monoMs },
    );

    try {
      // Starts idle with histogram disabled (0 idle wakeups/s).
      assert.equal(telemetry.isHistogramEnabled(), false);

      // Jump wall-clock FORWARD by +24 hours while idle; monotonic clock advances normally (+120ms).
      wallMs += 86_400_000;
      monoMs += 120;
      await new Promise((r) => setTimeout(r, 150));
      const idlePulses = events.filter((e) => e.kind === "sys.host_pulse" && e.data.elSampleMode === "idle");
      assert.ok(idlePulses.length >= 1, "expected idle pulse after +24h Date.now() jump");
      const idlePulse = idlePulses[idlePulses.length - 1]!;
      assert.equal(idlePulse.data.elMaxMs, 0, "+24h wall-clock step must NEVER fabricate an 86400000ms idle stall");
      assert.equal(idlePulse.data.elP99Ms, 0);
      assert.equal(idlePulse.data.elMeanMs, 0);

      // Sub-interval active session: starts AND finishes before the next pulse tick.
      // notifyActivity() must activate the 20ms histogram IMMEDIATELY instead of waiting for the next tick.
      activeStreams = 1;
      telemetry.notifyActivity();
      assert.equal(telemetry.isHistogramEnabled(), true, "histogram must enable immediately when activity starts");
      await new Promise((r) => setTimeout(r, 45));

      // Session finishes before next pulse: notifyActivity() disables histogram immediately (back to 0 idle wakeups),
      // while preserving recorded samples until the upcoming pulse reports them.
      activeStreams = 0;
      telemetry.notifyActivity();
      assert.equal(telemetry.isHistogramEnabled(), false, "histogram must disable immediately once activity stops");

      monoMs += 120;
      const beforePulse = events.length;
      await new Promise((r) => setTimeout(r, 160));
      const postSessionPulses = events.slice(beforePulse).filter((e) => e.kind === "sys.host_pulse");
      assert.ok(postSessionPulses.length >= 1, "expected pulse after short sub-interval session");
      assert.equal(
        postSessionPulses[0]!.data.elSampleMode,
        "active",
        "sub-interval active session must be reported with active 20ms histogram stats on next pulse",
      );
      assert.equal(postSessionPulses[0]!.data.elResolutionMs, EVENT_LOOP_HISTOGRAM_RESOLUTION_MS);

      // Subsequent pulse while still idle returns cleanly to idle mode.
      monoMs += 120;
      const beforeNextIdle = events.length;
      await new Promise((r) => setTimeout(r, 160));
      const nextIdlePulses = events
        .slice(beforeNextIdle)
        .filter((e) => e.kind === "sys.host_pulse" && e.data.elSampleMode === "idle");
      assert.ok(nextIdlePulses.length >= 1, "must return to idle mode after draining active session samples");
    } finally {
      telemetry();
    }
  });

  it("empirically cuts idle OS interrupt wakeups to near-zero on macOS when startHostTelemetry runs idle", () => {
    if (process.platform !== "darwin") return;
    const sysTelPath = resolve(import.meta.dirname, "../src/sysTelemetry.ts");
    const script = `
import ctypes, subprocess, time, sys
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
class RusageInfoV2(ctypes.Structure):
    _fields_ = [
        ("ri_uuid", ctypes.c_uint8 * 16),
        ("ri_user_time", ctypes.c_uint64),
        ("ri_system_time", ctypes.c_uint64),
        ("ri_pkg_idle_wkups", ctypes.c_uint64),
        ("ri_interrupt_wkups", ctypes.c_uint64),
        ("ri_pageins", ctypes.c_uint64),
        ("ri_wired_size", ctypes.c_uint64),
        ("ri_resident_size", ctypes.c_uint64),
        ("ri_phys_footprint", ctypes.c_uint64),
        ("ri_proc_start_abstime", ctypes.c_uint64),
        ("ri_proc_exit_abstime", ctypes.c_uint64),
        ("ri_child_user_time", ctypes.c_uint64),
        ("ri_child_system_time", ctypes.c_uint64),
        ("ri_child_pkg_idle_wkups", ctypes.c_uint64),
        ("ri_child_interrupt_wkups", ctypes.c_uint64),
        ("ri_child_pageins", ctypes.c_uint64),
        ("ri_child_elapsed_abstime", ctypes.c_uint64),
        ("ri_diskio_bytesread", ctypes.c_uint64),
        ("ri_diskio_byteswritten", ctypes.c_uint64),
    ]
def measure(active_streams):
    code = f"import {{ startHostTelemetry }} from {sys.argv[1]!r}; startHostTelemetry(() => {{}}, () => ({{ agentCount: 1, activeStreams: {active_streams}, directPeers: 0 }}), 60000); setInterval(() => {{}}, 60000);"
    p = subprocess.Popen(["node", "--no-warnings", "--input-type=module", "-e", code])
    time.sleep(0.35)
    a = RusageInfoV2()
    lib.proc_pid_rusage(p.pid, 2, ctypes.byref(a))
    t0 = time.monotonic()
    time.sleep(1.5)
    b = RusageInfoV2()
    lib.proc_pid_rusage(p.pid, 2, ctypes.byref(b))
    dt = time.monotonic() - t0
    p.terminate()
    p.wait()
    return ((b.ri_pkg_idle_wkups + b.ri_interrupt_wkups) - (a.ri_pkg_idle_wkups + a.ri_interrupt_wkups)) / dt
print(f"{measure(0):.2f},{measure(1):.2f}")
`;
    const out = execFileSync("python3", ["-c", script, sysTelPath], { encoding: "utf8", timeout: 15_000 }).trim();
    const [idleWakesStr, activeWakesStr] = out.split(",");
    const idleWakes = Number(idleWakesStr);
    const activeWakes = Number(activeWakesStr);
    assert.ok(Number.isFinite(idleWakes) && Number.isFinite(activeWakes), `invalid wakeup output: ${out}`);
    assert.ok(idleWakes < 5, `idle startHostTelemetry must produce < 5 wakes/s (measured ${idleWakes}/s)`);
    assert.ok(activeWakes > 30, `active 20ms histogram sanity check (measured ${activeWakes}/s)`);
  });

  it("OsCaptureDriver enforces 16 MiB aggregate byte cap and evicts stale portal frames after idle TTL", async () => {
    const payload = Buffer.alloc(1024 * 1024, 0xab); // 1 MiB per captured frame
    const driver = new OsCaptureDriver({
      platform: "darwin",
      hasCmd: () => false,
    });
    const priv = driver as unknown as {
      captureWindowUncached: (id: string) => Promise<{
        width: number;
        height: number;
        mime: string;
        rawBytes: Buffer;
        at: number;
      }>;
      lastFrameCache: Map<string, { at: number; bytes: number; frame: unknown }>;
      lastFrameCacheBytes: number;
      evictExpiredLastFrames: (now: number) => void;
    };
    priv.captureWindowUncached = async () => ({
      width: 1280,
      height: 720,
      mime: "image/jpeg",
      rawBytes: Buffer.from(payload),
      at: Date.now(),
    });

    try {
      // Insert 24 distinct 1 MiB frames -> total retained bytes MUST stay <= 16 MiB!
      for (let i = 0; i < 24; i += 1) {
        const res = await driver.captureWindow(`win-${i}`, { maxWidth: 1280, quality: 70, skipBase64: true });
        assert.ok(res?.rawBytes);
        assert.ok(
          priv.lastFrameCacheBytes <= 16 * 1024 * 1024,
          `step ${i}: lastFrameCacheBytes=${priv.lastFrameCacheBytes} exceeded 16 MiB cap`,
        );
      }
      assert.ok(priv.lastFrameCache.size <= 16, `expected <= 16 1MiB frames, got ${priv.lastFrameCache.size}`);

      // Advancing past 2s retain TTL must evict all idle frame buffers down to 0 bytes.
      priv.evictExpiredLastFrames(performance.now() + 5_000);
      assert.equal(priv.lastFrameCache.size, 0, "idle frame cache must evict to 0 entries");
      assert.equal(priv.lastFrameCacheBytes, 0, "idle frame cache must evict to 0 bytes");
    } finally {
      driver.dispose();
    }
  });

  it("OsCaptureDriver skips caching oversized single frames (> 16 MiB) even when cache is empty", async () => {
    const driver = new OsCaptureDriver({
      platform: "darwin",
      hasCmd: () => false,
    });
    const priv = driver as unknown as {
      captureWindowUncached: (id: string) => Promise<{
        width: number;
        height: number;
        mime: string;
        rawBytes?: Buffer;
        data?: string;
        at: number;
      }>;
      lastFrameCache: Map<string, { at: number; bytes: number; frame: unknown }>;
      lastFrameCacheBytes: number;
    };

    try {
      // Seed a normal 1 MiB cached frame for win-big.
      priv.captureWindowUncached = async () => ({
        width: 1280,
        height: 720,
        mime: "image/jpeg",
        rawBytes: Buffer.alloc(1024 * 1024, 0x11),
        at: Date.now(),
      });
      await driver.captureWindow("win-big", { maxWidth: 1280, quality: 70, skipBase64: true });
      assert.equal(priv.lastFrameCache.size, 1);

      // Oversized 17 MiB rawBytes frame on same key must evict the old key and NEVER be inserted.
      priv.captureWindowUncached = async () => ({
        width: 2560,
        height: 1440,
        mime: "image/jpeg",
        rawBytes: Buffer.alloc(17 * 1024 * 1024, 0x22),
        at: Date.now(),
      });
      const bigRes = await driver.captureWindow("win-big", {
        maxWidth: 1280,
        quality: 70,
        skipBase64: true,
        sinceNativeSeq: "1",
      });
      assert.equal(bigRes?.rawBytes?.byteLength, 17 * 1024 * 1024);
      assert.equal(priv.lastFrameCache.size, 0, "oversized raw frame must not enter empty cache");
      assert.equal(priv.lastFrameCacheBytes, 0, "oversized raw frame must leave 0 cached bytes");

      // Combined rawBytes (9 MiB) + base64 data (8 MiB) = 17 MiB > 16 MiB must also be skipped.
      priv.captureWindowUncached = async () => ({
        width: 2560,
        height: 1440,
        mime: "image/jpeg",
        rawBytes: Buffer.alloc(9 * 1024 * 1024, 0x33),
        data: "A".repeat(8 * 1024 * 1024),
        at: Date.now(),
      });
      const comboRes = await driver.captureWindow("win-combo", { maxWidth: 1280, quality: 70, skipBase64: true });
      assert.ok(comboRes?.rawBytes && comboRes?.data);
      assert.equal(priv.lastFrameCache.size, 0, "oversized combined raw+base64 frame must not enter cache");
      assert.equal(priv.lastFrameCacheBytes, 0);
    } finally {
      driver.dispose();
    }
  });

  it("OsCaptureDriver lastFrameCache TTL uses monotonic clock and resists -24h backward Date.now() jumps", async (t) => {
    let monoMs = 10_000;
    let wallMs = Date.now();
    t.mock.method(Date, "now", () => wallMs);

    const driver = new OsCaptureDriver({
      platform: "darwin",
      hasCmd: () => false,
      monotonicNowMs: () => monoMs,
    });
    const priv = driver as unknown as {
      captureWindowUncached: (id: string) => Promise<{
        width: number;
        height: number;
        mime: string;
        rawBytes: Buffer;
        at: number;
      }>;
      lastFrameCache: Map<string, { at: number; bytes: number; frame: unknown }>;
      lastFrameCacheBytes: number;
      evictExpiredLastFrames: (now?: number) => void;
    };

    let captureCalls = 0;
    priv.captureWindowUncached = async () => {
      captureCalls += 1;
      return {
        width: 1280,
        height: 720,
        mime: "image/jpeg",
        rawBytes: Buffer.alloc(64 * 1024, captureCalls),
        at: wallMs,
      };
    };

    try {
      await driver.captureWindow("win-clock", { maxWidth: 1280, quality: 70, skipBase64: true });
      assert.equal(captureCalls, 1);
      assert.equal(priv.lastFrameCache.size, 1);

      // Step wall-clock BACKWARD by 24 hours; monotonic clock advances by only 10ms (< 45ms TTL) => cache hit.
      wallMs -= 86_400_000;
      monoMs += 10;
      await driver.captureWindow("win-clock", { maxWidth: 1280, quality: 70, skipBase64: true });
      assert.equal(captureCalls, 1, "cache hit must follow monotonic age even after -24h wall-clock step");

      // Advance monotonic clock past 45ms short reuse TTL (wall-clock still -24h!) => MUST miss cache.
      monoMs += 100;
      await driver.captureWindow("win-clock", { maxWidth: 1280, quality: 70, skipBase64: true });
      assert.equal(captureCalls, 2, "cache must expire monotonically despite -24h wall-clock step");

      // Advance monotonic clock past 2s retain TTL (wall-clock still -24h!) => MUST evict to 0 bytes.
      monoMs += 2_500;
      priv.evictExpiredLastFrames();
      assert.equal(priv.lastFrameCache.size, 0, "retain TTL must evict monotonically despite -24h wall-clock step");
      assert.equal(priv.lastFrameCacheBytes, 0);
    } finally {
      driver.dispose();
    }
  });

  it("PortalManager backs off idle hook window-delta watcher from 850ms to 5000ms when no viewer or launch intent is active", (t) => {
    const pm = new PortalManager({
      hostId: () => "local",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({ extraRoots: [] }),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => false,
      onPortalEvent: () => {},
      captureDeps: { platform: "darwin", hasCmd: () => false },
    });
    t.after(() => pm.stop());
    t.mock.method(pm, "isHookRunning", () => true);

    const inspect = () =>
      pm as unknown as {
        windowDeltaTimer: NodeJS.Timeout | null;
        windowDeltaIntervalMs: number;
      };

    // Active viewer subscription uses fast 850ms cadence.
    const unsub = pm.subscribe("viewer-1", {}, () => {});
    assert.ok(inspect().windowDeltaTimer);
    assert.equal(inspect().windowDeltaIntervalMs, 850);

    // Unsubscribing while hook runs keeps watcher alive (preserving portal-watch-lifetime contract)
    // but backs off to 5000ms idle cadence (~6x fewer idle IPC wakeups).
    unsub();
    assert.ok(inspect().windowDeltaTimer);
    assert.equal(inspect().windowDeltaIntervalMs, 5_000);

    // Re-subscribing immediately restores 850ms responsive cadence.
    const unsub2 = pm.subscribe("viewer-2", {}, () => {});
    assert.equal(inspect().windowDeltaIntervalMs, 850);
    unsub2();
    assert.equal(inspect().windowDeltaIntervalMs, 5_000);
  });
});
