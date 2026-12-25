/**
 * Permanent P0 Regression & Adversarial Suite (Track 7 - Hostd Resilience):
 * 1. WS close code 4000 ("replaced") immediately stops the hostd reconnect storm and logs diagnostics.
 * 2. macOS Swift `StreamReceiver` pairs `CVPixelBufferGetIOSurface` + `IOSurfaceIncrementUseCount`
 *    with exact `IOSurfaceDecrementUseCount` on replace / clear / deinit / checkout defer, plus
 *    live `CGDisplayBounds` verification before StreamSlot reuse.
 * 3. `PortalCaptureWatchdog`: active `Refresh()` probes on stall, exponential backoff rebuild after
 *    repeated unresponsiveness, reset on fresh sample, and 30s background viewer park / foreground wake.
 * 4. `AdaptiveRefineScheduler` (100ms -> 1.6s, max 30s, debt-cleared 0 B/s idle silence) +
 *    `MicroChangeThrottle` (160x90 luma grid <1% micro-change 4fps throttle + 1.5s input grace) +
 *    `sharp_hold` ABR resolution lock + live `PortalManager` 1Hz `portal_pulse` & `viewer_log`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebSocketServer } from "ws";
import {
  HOST_WS_CLOSE_REPLACED_CODE,
  PORTAL_ADAPTIVE_REFINE_MAX_DURATION_MS,
  PORTAL_ADAPTIVE_REFINE_MAX_INTERVAL_MS,
  PORTAL_ADAPTIVE_REFINE_START_MS,
  PORTAL_CAPTURE_REBUILD_BASE_MS,
  PORTAL_CAPTURE_REBUILD_FAIL_THRESHOLD,
  PORTAL_CAPTURE_REBUILD_MAX_MS,
  PORTAL_CAPTURE_STALL_REFRESH_MS,
  PORTAL_HIDDEN_PARK_MS,
  PORTAL_INPUT_FULL_FPS_GRACE_MS,
  PORTAL_MICRO_CHANGE_GRID_HEIGHT,
  PORTAL_MICRO_CHANGE_GRID_WIDTH,
  PORTAL_MICRO_CHANGE_MAX_FPS,
  type PortalInputAction,
  type PortalPulseMessage,
  type PortalResilienceConfigExt,
} from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { MAC_SWIFT_SRC } from "../src/portal/osCapture.ts";
import {
  PortalCaptureWatchdog,
  areDisplayBoundsReusable,
  computeCaptureRebuildBackoffMs,
  tickPortalWatcherPulse,
} from "../src/portal/captureWatchdog.ts";
import {
  AdaptiveRefineScheduler,
  MICRO_CHANGE_GRID_CELLS,
  MicroChangeThrottle,
  computeLumaGridChangeRatio,
  downsampleRgbaToLumaGrid160x90,
  resolveAdaptiveTargetWidth,
} from "../src/portal/portalAdaptiveRefine.ts";
import { PortalManager } from "../src/portal/index.ts";

describe("P0 Track 7: Host 4000 Stop-Reconnect, IOSurface UseCount, Capture Watchdog & Adaptive Refine", () => {
  test("1. Live WS close code 4000 ('replaced') halts infinite hostd takeover reconnect storm with diagnostic log", async (t) => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(() => wss.close());
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const port = (wss.address() as { port: number }).port;

    let connectionAttempts = 0;
    wss.on("connection", (ws) => {
      connectionAttempts += 1;
      ws.close(HOST_WS_CLOSE_REPLACED_CODE, "replaced");
    });

    const logs: string[] = [];
    const host = new Host({
      config: {
        server: `http://127.0.0.1:${port}`,
        token: "tok-test-4000-takeover",
        deviceId: "dev-host-4000-1",
        name: "test-host-4000",
        direct: false,
        autoResume: false,
      },
      autoStartUniflo: false,
      directBootstrapPath: null,
      log: (m) => logs.push(m),
    });
    t.after(() => host.stop());

    await host.start();
    // Wait long enough that a 500ms-1000ms reconnect loop would have fired multiple times.
    await new Promise((r) => setTimeout(r, 1_100));

    assert.equal(
      connectionAttempts,
      1,
      `hostd must NOT reconnect after WS close 4000 replaced; observed ${connectionAttempts} connection(s)`,
    );
    assert.ok(
      logs.some((line) => line.includes("4000") && line.includes("replaced") && line.includes("stopping reconnect loop")),
      `expected clear 4000 takeover diagnostic log, got: ${JSON.stringify(logs)}`,
    );
  });

  test("2. macOS Swift helper pairs IOSurfaceIncrementUseCount / IOSurfaceDecrementUseCount and live CGDisplayBounds check", () => {
    assert.match(MAC_SWIFT_SRC, /\bimport CoreVideo\b/, "Swift helper must import CoreVideo");
    assert.match(MAC_SWIFT_SRC, /\bimport IOSurface\b/, "Swift helper must import IOSurface");
    assert.match(MAC_SWIFT_SRC, /CVPixelBufferGetIOSurface\(buf\)/, "StreamReceiver must extract IOSurface from CVImageBuffer");

    const incMatches = MAC_SWIFT_SRC.match(/IOSurfaceIncrementUseCount\(/g) ?? [];
    const decMatches = MAC_SWIFT_SRC.match(/IOSurfaceDecrementUseCount\(/g) ?? [];
    assert.ok(incMatches.length >= 2, `expected >= 2 IOSurfaceIncrementUseCount calls (retain + checkout), got ${incMatches.length}`);
    assert.ok(decMatches.length >= 4, `expected >= 4 IOSurfaceDecrementUseCount calls (replace + clear + deinit + checkout defer), got ${decMatches.length}`);
    assert.match(MAC_SWIFT_SRC, /deinit\s*\{[\s\S]*?IOSurfaceDecrementUseCount/, "StreamReceiver deinit must decrement retained IOSurface");
    assert.match(MAC_SWIFT_SRC, /defer\s*\{[\s\S]*?IOSurfaceDecrementUseCount/, "capture checkout must release IOSurface in defer");
    assert.match(MAC_SWIFT_SRC, /let liveB = CGDisplayBounds\(did\)/, "capture must verify live CGDisplayBounds before reusing a display slot");
    assert.match(MAC_SWIFT_SRC, /refineIntervalMs\s*=\s*min\(1_600,\s*refineIntervalMs\s*\*\s*2\)/, "VideoToolboxEncoder must use adaptive 100ms->1.6s refinement schedule");
    assert.match(MAC_SWIFT_SRC, /nowMs - refineStartMs > 30_000/, "VideoToolboxEncoder adaptive refinement must cap at 30s");

    assert.equal(
      areDisplayBoundsReusable({ x: 0, y: 0, width: 1920, height: 1080 }, { x: 0, y: 0, width: 1920, height: 1080 }),
      true,
    );
    assert.equal(
      areDisplayBoundsReusable({ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 1920, height: 1080 }),
      false,
      "drifted headless virtual display origin must invalidate slot reuse",
    );
    assert.equal(
      areDisplayBoundsReusable({ x: 0, y: 0, width: 1920, height: 1080 }, { x: 0, y: 0, width: 0, height: 0 }),
      false,
      "zero-sized disconnected display bounds must invalidate slot reuse",
    );
  });

  test("3. PortalCaptureWatchdog probes on stall, rebuilds with exponential backoff, and parks capture after 30s hidden", () => {
    let clock = 10_000;
    const events: string[] = [];
    const wd = new PortalCaptureWatchdog({
      portalId: "ptl-wd-1",
      now: () => clock,
      callbacks: {
        onRefresh: (_id, reason) => events.push(`refresh:${reason}`),
        onRebuild: (_id, attempt, backoff) => events.push(`rebuild:${attempt}:${backoff}`),
        onParkChange: (_id, parked) => events.push(`park:${parked}`),
      },
    });

    // Healthy within threshold -> no action
    clock += PORTAL_CAPTURE_STALL_REFRESH_MS - 1;
    assert.equal(wd.evaluate(clock).kind, "none");

    // Stall #1 & #2 -> active Refresh probes
    clock += 1;
    assert.equal(wd.evaluate(clock).kind, "refresh");
    clock += PORTAL_CAPTURE_STALL_REFRESH_MS;
    assert.equal(wd.evaluate(clock).kind, "refresh");

    // Stall #3 (>= threshold) -> rebuild #1 with base backoff (1s)
    clock += PORTAL_CAPTURE_STALL_REFRESH_MS;
    const r1 = wd.evaluate(clock);
    assert.equal(r1.kind, "rebuild");
    assert.equal(r1.attempt, 1);
    assert.equal(r1.backoffMs, PORTAL_CAPTURE_REBUILD_BASE_MS);

    // Subsequent consecutive failures scale exponentially up to ceiling (16s)
    assert.equal(computeCaptureRebuildBackoffMs(1), 1_000);
    assert.equal(computeCaptureRebuildBackoffMs(2), 2_000);
    assert.equal(computeCaptureRebuildBackoffMs(3), 4_000);
    assert.equal(computeCaptureRebuildBackoffMs(5), PORTAL_CAPTURE_REBUILD_MAX_MS);
    assert.equal(computeCaptureRebuildBackoffMs(12), PORTAL_CAPTURE_REBUILD_MAX_MS);

    // Fresh sample resets stall & rebuild counters completely
    wd.recordSample(clock + 100);
    assert.equal(wd.snapshot().consecutiveStalls, 0);
    assert.equal(wd.snapshot().rebuildAttempts, 0);

    // Viewer hidden >= 30s parks capture; foreground return immediately unparks & refreshes
    clock += 500;
    wd.setViewerHidden(true, clock);
    clock += PORTAL_HIDDEN_PARK_MS - 1;
    assert.equal(wd.isParked, false);
    clock += 1;
    assert.equal(wd.evaluate(clock).kind, "parked");
    assert.equal(wd.isParked, true);

    clock += 5_000;
    wd.setViewerHidden(false, clock);
    assert.equal(wd.isParked, false);
    assert.ok(events.includes("park:true"));
    assert.ok(events.includes("park:false"));
    assert.ok(events.includes("refresh:unpark"));
    assert.equal(PORTAL_CAPTURE_REBUILD_FAIL_THRESHOLD, 3);
  });

  test("4. AdaptiveRefineScheduler (100ms->1.6s max 30s, 0 B/s idle) & 160x90 MicroChangeThrottle (4fps + 1.5s input grace)", () => {
    const refine = new AdaptiveRefineScheduler({ qualityMode: "sharp_hold" });
    let t = 50_000;
    refine.recordFrameEncoded("keyframe", t, 420_000, 300_000);

    // Before first 100ms due -> wait
    assert.equal(refine.poll(t + PORTAL_ADAPTIVE_REFINE_START_MS - 1).shouldRefine, false);

    // Adaptive doubling intervals: 100ms -> 200ms -> 400ms -> 800ms -> 1600ms, then debt cleared (0 B/s)
    const intervals: number[] = [];
    t += PORTAL_ADAPTIVE_REFINE_START_MS;
    for (let step = 0; step < 10; step += 1) {
      const dec = refine.poll(t);
      if (!dec.shouldRefine) break;
      assert.equal(dec.targetMaxQp, 18, "sharp_hold must request tighter QP (18)");
      if (dec.nextDueInMs !== null) {
        intervals.push(dec.nextDueInMs);
        t += dec.nextDueInMs;
      }
    }
    assert.ok(intervals.length >= 3, `expected >= 3 adaptive steps, got ${JSON.stringify(intervals)}`);
    assert.equal(intervals[0], 200);
    assert.equal(intervals[1], 400);
    assert.equal(intervals[2], 800);
    assert.ok(intervals.every((ms) => ms <= PORTAL_ADAPTIVE_REFINE_MAX_INTERVAL_MS));

    // Once debt clears, subsequent idle polls emit ZERO frames (0 B/s idle silence)
    assert.equal(refine.poll(t + 5_000).shouldRefine, false);
    assert.equal(refine.isRefining, false);

    // Hard 30s max duration stops refinement even if debt remained
    refine.recordFrameEncoded("keyframe", 100_000);
    assert.equal(refine.poll(100_000 + PORTAL_ADAPTIVE_REFINE_MAX_DURATION_MS + 1).shouldRefine, false);
    assert.equal(refine.isRefining, false);

    // sharp_hold locks resolution against ABR downscaling
    assert.equal(
      resolveAdaptiveTargetWidth({ qualityMode: "sharp_hold", requestedMaxWidth: 2048, proposedAbrWidth: 1280 }),
      2048,
    );
    assert.equal(
      resolveAdaptiveTargetWidth({ qualityMode: "hd60", requestedMaxWidth: 1600, proposedAbrWidth: 1280 }),
      1280,
    );

    // 160x90 micro-change throttle: <1% change capped at 4fps (250ms), full FPS during 1.5s post-input grace
    assert.equal(MICRO_CHANGE_GRID_CELLS, PORTAL_MICRO_CHANGE_GRID_WIDTH * PORTAL_MICRO_CHANGE_GRID_HEIGHT);
    const rgba = new Uint8Array(320 * 180 * 4).fill(120);
    const baseGrid = downsampleRgbaToLumaGrid160x90(rgba, 320, 180);
    const blinkGrid = new Uint8Array(baseGrid);
    // Flip 20 cells (~0.14% < 1%) simulating a blinking terminal cursor
    for (let i = 0; i < 20; i += 1) blinkGrid[i] = 240;
    const ratio = computeLumaGridChangeRatio(baseGrid, blinkGrid);
    assert.ok(ratio > 0 && ratio < 0.01, `expected <1% micro-change ratio, got ${ratio}`);

    const throttle = new MicroChangeThrottle();
    assert.equal(throttle.evaluate(baseGrid, 1_000).allowEmit, true);
    // 50ms later (< 250ms) with <1% cursor blink -> throttled to 4fps
    const throttled = throttle.evaluate(blinkGrid, 1_050);
    assert.equal(throttled.microChange, true);
    assert.equal(throttled.allowEmit, false);
    assert.equal(throttled.effectiveFpsCap, PORTAL_MICRO_CHANGE_MAX_FPS);
    // 250ms later -> allowed
    assert.equal(throttle.evaluate(blinkGrid, 1_250).allowEmit, true);

    // User input unlocks 1.5s full-FPS grace window immediately
    throttle.recordUserInput(1_300);
    const blinkGrid2 = new Uint8Array(blinkGrid);
    blinkGrid2[0] = 120;
    const inGrace = throttle.evaluate(blinkGrid2, 1_316);
    assert.equal(inGrace.inInputGrace, true);
    assert.equal(inGrace.allowEmit, true);
    // After 1.5s grace expires, micro-change throttling resumes cleanly
    const blinkGrid3 = new Uint8Array(blinkGrid2);
    blinkGrid3[0] = 240;
    assert.equal(throttle.evaluate(blinkGrid3, 1_300 + PORTAL_INPUT_FULL_FPS_GRACE_MS + 20).allowEmit, true);
    const blinkGrid4 = new Uint8Array(blinkGrid3);
    blinkGrid4[0] = 120;
    assert.equal(throttle.evaluate(blinkGrid4, 1_300 + PORTAL_INPUT_FULL_FPS_GRACE_MS + 60).allowEmit, false);
  });

  test("5. PortalManager emits 1Hz portal_pulse (encoderFrames, inputSeq, mode) and ingests viewer_log", async (t) => {
    const portalLogs: string[] = [];
    const mgr = new PortalManager({
      hostId: () => "host-pulse-1",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({ privateDirs: [], extraRoots: [] }),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => true,
      onPortalEvent: () => {},
      log: (_lvl, msg) => portalLogs.push(msg),
    });
    t.after(() => mgr.stop());

    // Seed a synthetic window item and stub captureFrame so headless Linux/macOS/Windows CI never invokes OS screen capture.
    const itemMap = (mgr as unknown as { items: Map<string, Record<string, unknown>> }).items;
    itemMap.set("ptl-live-1", {
      id: "ptl-live-1",
      hostId: "host-pulse-1",
      kind: "window",
      title: "Test Desktop",
      canInteract: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    (mgr as unknown as { captureFrame: () => Promise<{ frame: null; unchanged: true; nativeSeq: string }> }).captureFrame =
      async () => ({ frame: null, unchanged: true, nativeSeq: "1" });

    const pulses: PortalPulseMessage[] = [];
    const unsub = mgr.subscribe(
      "stream-pulse-1",
      { portalId: "ptl-live-1", fps: 20, maxWidth: 2048, quality: 88 },
      (ev) => {
        const raw = ev as unknown as { kind?: string };
        if (raw.kind === "portal_pulse") pulses.push(ev as unknown as PortalPulseMessage);
      },
      "viewer-1",
    );
    t.after(unsub);

    const cfgExt: PortalInputAction & PortalResilienceConfigExt = {
      type: "config",
      qualityMode: "sharp_hold",
      viewerLog: {
        kind: "viewer_log",
        portalId: "ptl-live-1",
        category: "freeze",
        level: "warn",
        message: "freeze detected cause=not_drawn stalledMs=2100",
        cause: "not_drawn",
        surfaceEpoch: 1,
        at: Date.now(),
      },
    };
    await mgr.sendInput("ptl-live-1", cfgExt, "viewer-1");

    // Wait just over 1s for the strictly 1Hz portal_pulse tick
    await new Promise((r) => setTimeout(r, 1_250));
    assert.ok(pulses.length >= 1 && pulses.length <= 2, `expected 1-2 strictly 1Hz portal_pulse messages in 1.25s, got ${pulses.length}`);
    assert.equal(pulses[0]!.portalId, "ptl-live-1");
    assert.equal(pulses[0]!.mode, "sharp_hold");
    assert.ok(
      portalLogs.some((m) => m.includes("portal.viewer_log[freeze]") && m.includes("not_drawn")),
      `expected viewer_log ingestion in hostd logs, got: ${JSON.stringify(portalLogs)}`,
    );

    // Lightweight viewerHidden / viewerLog-only config MUST NOT bump configEpoch or clear lastNativeSeq/lastHash!
    const internal = mgr as unknown as {
      streamWatchers: Map<string, { lastHash?: string; lastNativeSeq?: number; watchdog?: PortalCaptureWatchdog }>;
      portalConfigEpochByPortal?: Map<string, number>;
    };
    const watcher = internal.streamWatchers.get("stream-pulse-1")!;
    watcher.lastHash = "steady-hash-1";
    watcher.lastNativeSeq = 42;
    const epochBefore = internal.portalConfigEpochByPortal?.get("ptl-live-1") ?? 0;

    await mgr.sendInput(
      "ptl-live-1",
      { type: "config", viewerHidden: true, viewerLog: { kind: "viewer_log", portalId: "ptl-live-1", category: "freeze", level: "info", message: "bg", at: Date.now() } } as unknown as PortalInputAction,
      "viewer-1",
    );
    assert.equal(internal.portalConfigEpochByPortal?.get("ptl-live-1") ?? 0, epochBefore, "lightweight viewerHidden/viewerLog config must NOT bump configEpoch");
    assert.equal(watcher.lastHash, "steady-hash-1", "lightweight config must NOT clear lastHash");
    assert.equal(watcher.lastNativeSeq, 42, "lightweight config must NOT clear lastNativeSeq");
  });

  test("6. Unchanged idle frames preserve 0 B/s silence (0 false watchdog stalls), 1Hz pulse drains refining->false & encoded micro-change throttles at 4fps", () => {
    let refreshes = 0;
    let rebuilds = 0;
    let clock = 50_000;
    const wd = new PortalCaptureWatchdog({
      portalId: "ptl-idle-1",
      now: () => clock,
      callbacks: {
        onRefresh: () => { refreshes += 1; },
        onRebuild: () => { rebuilds += 1; },
      },
    });
    const refine = new AdaptiveRefineScheduler({ qualityMode: "sharp_hold" });
    refine.recordFrameEncoded("keyframe", clock, 350_000, 280_000);
    const sent: Array<{ kind?: string; refining?: boolean }> = [];
    const target = {
      lastPulseSentAt: 0,
      lastSentSeq: 1,
      lastSentAt: clock,
      fps: 20,
      rttEwmaMs: 12,
      effectiveQuality: 88,
      qualityMode: "sharp_hold" as const,
      encoderFrames: 1,
      inputSeq: 0,
      watchdog: wd,
      refine,
      send: (ev: unknown) => { sent.push(ev as { kind?: string; refining?: boolean }); },
    };

    // Simulate 10 seconds of static idle screen where capture returns unchanged:true every 400ms
    for (let i = 0; i < 25; i += 1) {
      clock += 400;
      wd.recordSample(clock);
      tickPortalWatcherPulse("ptl-idle-1", target, { width: 1920, height: 1080 }, clock);
    }
    assert.equal(refreshes, 0, "unchanged:true samples must keep watchdog healthy with 0 false refreshes");
    assert.equal(rebuilds, 0, "unchanged:true samples must trigger 0 false rebuilds");
    const pulses = sent.filter((e) => e.kind === "portal_pulse");
    assert.ok(pulses.length >= 8 && pulses.length <= 12, `expected ~10 1Hz pulses over 10s (not 25), got ${pulses.length}`);
    assert.equal(pulses[pulses.length - 1]!.refining, false, "refining must drain back to false once refinement debt clears");

    // Encoded-byte micro-change throttle: tiny delta (<1%) capped at 4fps, full FPS during 1.5s input grace
    const mc = new MicroChangeThrottle();
    const frameA = new Uint8Array(8_192).fill(42);
    const frameB = new Uint8Array(frameA);
    frameB[10] = 99; // 1 byte diff -> tiny delta < 1%
    assert.equal(mc.evaluateEncodedBytes(frameA, 1_000).allowEmit, true);
    assert.equal(mc.evaluateEncodedBytes(frameB, 1_050).allowEmit, false, "micro encoded delta <250ms must throttle to 4fps");
    assert.equal(mc.evaluateEncodedBytes(frameB, 1_260).allowEmit, true, "micro encoded delta >=250ms emits at 4fps");
    mc.recordUserInput(1_300);
    assert.equal(mc.evaluateEncodedBytes(frameB, 1_320).allowEmit, true, "1.5s input grace bypasses 4fps micro-change cap");
  });
});
