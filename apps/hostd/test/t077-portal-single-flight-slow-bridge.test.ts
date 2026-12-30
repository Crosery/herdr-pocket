import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import type { PortalFramePayload, PortalStreamEvent } from "@herdr-pocket/protocol";
import { PortalManager } from "../src/portal/index.ts";
import {
  PortalSingleFlightCoordinator,
  canWatcherAcceptInFlightFrame,
  makePortalCaptureGeneration,
  shouldRestartWindowWatcherOnConfig,
} from "../src/portal/portalSingleFlight.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeTestPortalManager() {
  return new PortalManager({
    hostId: () => "host-sf-test",
    getAgents: () => [],
    getTerminals: () => new Map(),
    getFilesOptions: () => ({ extraRoots: [tmpdir()] }),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => false,
    onPortalEvent: () => {},
    captureDeps: {
      platform: "darwin",
      execBin: async () => ({ code: 1, stdout: Buffer.alloc(0), stderr: "" }),
      hasCmd: () => false,
      pathExists: () => false,
    },
  });
}

test("T-077 SlowBridge 1: single-flight shares one slow capture across duplicate subscribes and parallel rpc portal.frame without amplifying bridge calls", async () => {
  const pm = makeTestPortalManager();
  try {
    let bridgeCalls = 0;
    const h264Bytes = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);
    pm.capture.listWindows = async () => [{ id: "win-1", appName: "PreviewCanvas", title: "Preview", bounds: { x: 0, y: 0, width: 1024, height: 632 } }];
    pm.capture.captureWindow = async (_wid, opts) => {
      bridgeCalls += 1;
      await sleep(90);
      return {
        mime: opts?.preferredVideoCodec ? "video/h264" : "image/jpeg",
        codec: opts?.preferredVideoCodec ? "h264" : undefined,
        keyframe: Boolean(opts?.preferredVideoCodec),
        data: opts?.preferredVideoCodec ? "" : Buffer.from("fake-jpeg").toString("base64"),
        rawBytes: opts?.preferredVideoCodec ? h264Bytes : Buffer.from("fake-jpeg"),
        width: 1024,
        height: 632,
        nativeSeq: `seq-${bridgeCalls}`,
      };
    };

    const opened = await pm.openPortal({ agentKey: "host-sf-test/hc:1", kind: "window", windowId: "win-1", title: "PreviewCanvas" });
    const pid = opened.item.id;
    bridgeCalls = 0;
    const frames1: PortalFramePayload[] = [];
    const frames2: PortalFramePayload[] = [];

    // 1) Two concurrent subscribes + 1 parallel rpc portal.frame (JPEG) hit the same slow bridge simultaneously
    const unsub1 = pm.subscribe("st-1", { portalId: pid, binaryFrames: true, videoCodecs: ["h264"], transport: "local", fps: 2 }, (ev) => {
      if (ev.kind === "portal_frame") frames1.push(ev);
    }, "v1");
    await sleep(15);
    const unsub2 = pm.subscribe("st-2", { portalId: pid, binaryFrames: true, videoCodecs: ["h264"], transport: "local", fps: 2 }, (ev) => {
      if (ev.kind === "portal_frame") frames2.push(ev);
    }, "v1");
    const rpcPromise = pm.captureFrame(pid, { quality: 72 });
    await sleep(25);
    assert.equal(bridgeCalls, 1, `While slow capture is in flight, overlapping subscribes + rpc portal.frame must invoke bridge ONCE, got ${bridgeCalls}`);
    await sleep(95);
    const rpcRes = await rpcPromise;
    unsub1();
    unsub2();

    assert.equal(bridgeCalls, 1, `Slow bridge must only be invoked ONCE across overlapping subscribes + rpc portal.frame, got ${bridgeCalls}`);
    assert.ok(frames1.length >= 1 && frames1[0]!.mime === "video/h264", "Primary watcher must receive the in-flight H.264 keyframe");
    assert.ok(frames2.length >= 1 && frames2[0]!.mime === "video/h264", "Second watcher sharing single-flight must also receive Frame #1");
    assert.equal(rpcRes.frame, null, "Non-video rpc portal.frame sharing an in-flight H.264 capture must not launch a competing bridge call or return raw H.264");
  } finally {
    pm.stop();
  }
});

test("T-077 SlowBridge 2: in-place config { videoCodecs: [] } during slow H.264 first frame NEVER cancels/drops Frame #1, then next frame uses JPEG", async () => {
  const pm = makeTestPortalManager();
  try {
    let bridgeCalls = 0;
    const h264Bytes = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x01, 0x02]);
    pm.capture.listWindows = async () => [{ id: "win-slow", appName: "PreviewCanvas", title: "Preview", bounds: { x: 0, y: 0, width: 1024, height: 632 } }];
    pm.capture.captureWindow = async (_wid, opts) => {
      const idx = ++bridgeCalls;
      await sleep(idx === 1 ? 90 : 15);
      const isVid = Boolean(opts?.preferredVideoCodec);
      return {
        mime: isVid ? "video/h264" : "image/jpeg",
        codec: isVid ? "h264" : undefined,
        keyframe: isVid,
        data: isVid ? "" : jpegBytes.toString("base64"),
        rawBytes: isVid ? h264Bytes : Buffer.concat([jpegBytes, Buffer.from([idx])]),
        width: 1024,
        height: 632,
        nativeSeq: `slow-${idx}`,
      };
    };

    const opened = await pm.openPortal({ agentKey: "host-sf-test/hc:1", kind: "window", windowId: "win-slow", title: "PreviewCanvas" });
    const pid = opened.item.id;
    bridgeCalls = 0;
    const frames: PortalFramePayload[] = [];
    const unsub = pm.subscribe("st-slow", { portalId: pid, binaryFrames: true, videoCodecs: ["h264"], transport: "local", fps: 20 }, (ev) => {
      if (ev.kind === "portal_frame") frames.push(ev);
    }, "v1");

    // While H.264 Frame #1 is STILL in flight on the slow bridge (90ms), send config downgrade videoCodecs: []
    await sleep(25);
    await pm.sendInput(pid, { type: "config", keyframe: true, videoCodecs: [] }, "v1");
    assert.equal(bridgeCalls, 1, "Config update while first frame is in flight MUST NOT spawn a second competing bridge capture");

    // Wait for in-flight H.264 Frame #1 (at ~90ms) + next JPEG tick (~140ms)
    await sleep(170);
    unsub();

    assert.ok(frames.length >= 2, `Expected both rescued Frame #1 and subsequent JPEG frame, got ${frames.length}`);
    assert.equal(frames[0]!.mime, "video/h264", "In-flight H.264 Keyframe #1 must be delivered immediately rather than dropped");
    assert.equal(frames[0]!.keyframe, true);
    assert.equal(frames[1]!.mime, "image/jpeg", "Next capture tick must honor updated videoCodecs: [] and emit JPEG");
  } finally {
    pm.stop();
  }
});

test("T-077 SlowBridge 3: replacing watcher on same generation rescues in-flight Frame #1 instead of dropping it", async () => {
  const pm = makeTestPortalManager();
  try {
    let bridgeCalls = 0;
    const h264Bytes = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);
    pm.capture.captureWindow = async (_wid, opts) => {
      bridgeCalls += 1;
      await sleep(85);
      return {
        mime: opts?.preferredVideoCodec ? "video/h264" : "image/jpeg",
        codec: opts?.preferredVideoCodec ? "h264" : undefined,
        keyframe: Boolean(opts?.preferredVideoCodec),
        data: "",
        rawBytes: h264Bytes,
        width: 1024,
        height: 632,
        nativeSeq: `r-${bridgeCalls}`,
      };
    };

    const opened = await pm.openPortal({ agentKey: "host-sf-test/hc:1", kind: "window", windowId: "win-r", title: "Rescue" });
    const pid = opened.item.id;
    bridgeCalls = 0;
    const framesB: PortalFramePayload[] = [];

    // Watcher A starts slow capture (85ms), then gets torn down at 25ms and replaced by Watcher B
    const unsubA = pm.subscribe("st-A", { portalId: pid, binaryFrames: true, videoCodecs: ["h264"], transport: "local", fps: 2 }, () => {}, "v1");
    await sleep(25);
    unsubA();
    const unsubB = pm.subscribe("st-B", { portalId: pid, binaryFrames: true, videoCodecs: ["h264"], transport: "local", fps: 2 }, (ev) => {
      if (ev.kind === "portal_frame") framesB.push(ev);
    }, "v1");
    await sleep(95);
    unsubB();

    assert.equal(bridgeCalls, 1, `Replacement watcher on same generation must share the single in-flight capture, got ${bridgeCalls}`);
    assert.ok(framesB.length >= 1 && framesB[0]!.mime === "video/h264", "Watcher B must receive rescued Frame #1 from in-flight capture");
  } finally {
    pm.stop();
  }
});

test("T-077 SlowBridge 4: control-generation window switch strictly fences stale old-window capture (zero cross-bleed)", async () => {
  const pm = makeTestPortalManager();
  try {
    const winABytes = Buffer.from("OLD-WINDOW-A-PIXELS");
    const winBBytes = Buffer.from("NEW-WINDOW-B-PIXELS");
    pm.capture.captureWindow = async (wid) => {
      await sleep(wid === "win-A" ? 95 : 15);
      const raw = wid === "win-A" ? winABytes : winBBytes;
      return {
        mime: "image/jpeg",
        data: raw.toString("base64"),
        rawBytes: raw,
        width: 800,
        height: 600,
        nativeSeq: `${wid}-1`,
      };
    };

    const opened = await pm.openPortal({ agentKey: "host-sf-test/hc:1", kind: "window", windowId: "win-A", title: "Window A" });
    const pid = opened.item.id;
    const delivered: string[] = [];
    const unsub = pm.subscribe("st-switch", { portalId: pid, binaryFrames: true, transport: "local", fps: 15 }, (ev: PortalStreamEvent) => {
      if (ev.kind === "portal_frame" && ev.rawBytes) {
        delivered.push(Buffer.from(ev.rawBytes).toString("utf8"));
      }
    }, "v1");

    // While win-A slow capture is in flight, switch target window to win-B and advance control epoch
    await sleep(25);
    const item = pm.listPortals().find((x) => x.id === pid)!;
    item.windowId = "win-B";
    (pm as unknown as { bumpControlEpoch: (id: string) => number }).bumpControlEpoch(pid);
    // Wait long enough for BOTH win-B (15ms) and late win-A (95ms) to finish
    await sleep(160);
    unsub();

    assert.ok(delivered.length >= 1, "New window B must deliver frames cleanly");
    assert.ok(delivered.every((s) => s === "NEW-WINDOW-B-PIXELS"), `Zero stale win-A frames allowed after switch, got ${JSON.stringify(delivered)}`);
  } finally {
    pm.stop();
  }
});

test("T-077 SlowBridge 5: PortalSingleFlightCoordinator pure invariants & static unchanged screen never triggers churn", async () => {
  const sf = new PortalSingleFlightCoordinator();
  const gen1 = makePortalCaptureGeneration("win-1", 1, 1);
  const gen2 = makePortalCaptureGeneration("win-2", 1, 2);
  assert.notEqual(gen1, gen2);
  assert.equal(shouldRestartWindowWatcherOnConfig({ hasSentAnyFrame: false, hasInFlightCapture: true }), false);
  assert.equal(shouldRestartWindowWatcherOnConfig({ hasSentAnyFrame: true, hasInFlightCapture: true }), true);
  assert.equal(shouldRestartWindowWatcherOnConfig({ hasSentAnyFrame: false, hasInFlightCapture: false }), true);
  assert.equal(canWatcherAcceptInFlightFrame({ binaryFrames: true, videoCodecs: [], lastSentSeq: 0, everAcceptedVideo: true }, "video/h264", true), true);
  assert.equal(canWatcherAcceptInFlightFrame({ binaryFrames: true, videoCodecs: [], lastSentSeq: 0, everAcceptedVideo: false }, "video/h264", true), false);
  assert.equal(canWatcherAcceptInFlightFrame({ binaryFrames: true, videoCodecs: [], lastSentSeq: 5, everAcceptedVideo: false }, "video/h264", true), false);
  assert.equal(canWatcherAcceptInFlightFrame({ binaryFrames: false, videoCodecs: [], lastSentSeq: 0, everAcceptedVideo: false }, "image/jpeg", false), true);

  let runs = 0;
  const p1 = sf.run({ portalId: "p1", generation: gen1, execute: async () => { runs += 1; await sleep(40); return null; } });
  assert.equal(sf.hasInFlight("p1", gen1), true);
  assert.equal(sf.hasInFlight("p1", gen2), false);
  const p2 = sf.run({ portalId: "p1", generation: gen1, execute: async () => { runs += 1; return null; } });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(runs, 1);
  assert.equal(r1.shared, false);
  assert.equal(r2.shared, true);
  assert.equal(sf.hasInFlight("p1"), false);
});

test("T-077 SlowBridge 6: 8400ms blocked in-flight capture NEVER emits fake idle:true heartbeats (emits captureStalled), while true unchanged static screen emits idle:true", async () => {
  const { PortalCaptureWatchdog, tickPortalWatcherPulse } = await import("../src/portal/captureWatchdog.ts");

  // Control A: captureWindow hangs for 8400ms after Frame #1 while heartbeat timer ticks every 400ms
  let clock = 5_000;
  const wdStall = new PortalCaptureWatchdog({ portalId: "ptl-stall", now: () => clock });
  const eventsStall: PortalStreamEvent[] = [];
  const targetStall = {
    lastPulseSentAt: 0,
    lastSentSeq: 1,
    lastSentAt: clock,
    fps: 30,
    rttEwmaMs: 8,
    effectiveQuality: 78,
    qualityMode: "hd60" as const,
    encoderFrames: 1,
    inputSeq: 0,
    watchdog: wdStall,
    send: (ev: PortalStreamEvent) => eventsStall.push(ev),
  };

  for (let elapsed = 400; elapsed <= 8_400; elapsed += 400) {
    clock = 5_000 + elapsed;
    tickPortalWatcherPulse("ptl-stall", targetStall, { width: 1024, height: 632 }, clock, elapsed);
  }

  const stalledHeartbeats = eventsStall.filter(
    (e): e is Extract<PortalStreamEvent, { kind: "portal_heartbeat" }> => e.kind === "portal_heartbeat" && e.at >= 5_000 + 1_600,
  );
  assert.ok(stalledHeartbeats.length >= 15, `Expected continuous heartbeats during 8.4s stall, got ${stalledHeartbeats.length}`);
  assert.ok(
    stalledHeartbeats.every((h) => h.idle === false && h.captureStalled === true && (h.captureStalledMs ?? 0) >= 1_500),
    `Hung capture MUST NEVER emit fake idle:true; got ${JSON.stringify(stalledHeartbeats.slice(0, 3))}`,
  );
  const stalledPulses = eventsStall.filter(
    (e) => (e as { kind?: string }).kind === "portal_pulse" && (e as { at: number }).at >= 5_000 + 1_600,
  ) as Array<{ captureHealthy?: boolean; captureStalled?: boolean; captureStalledMs?: number }>;
  assert.ok(stalledPulses.length >= 6);
  assert.ok(
    stalledPulses.every((p) => p.captureHealthy === false && p.captureStalled === true && (p.captureStalledMs ?? 0) >= 1_500),
    `Hung capture pulses MUST report captureStalled:true & captureHealthy:false`,
  );

  // Recovery: capture finally returns a new frame -> next tick restores captureHealthy:true & idle:true
  clock += 600;
  targetStall.lastSentSeq = 2;
  targetStall.lastSentAt = clock;
  targetStall.encoderFrames = 2;
  wdStall.recordSample(clock);
  eventsStall.length = 0;
  clock += 1_000;
  wdStall.recordSample(clock);
  tickPortalWatcherPulse("ptl-stall", targetStall, { width: 1024, height: 632 }, clock, 0);
  const recoveredHb = eventsStall.find((e) => e.kind === "portal_heartbeat") as { idle?: boolean; captureStalled?: boolean } | undefined;
  const recoveredPulse = eventsStall.find((e) => (e as { kind?: string }).kind === "portal_pulse") as { captureHealthy?: boolean; captureStalled?: boolean } | undefined;
  assert.equal(recoveredHb?.idle, true);
  assert.equal(recoveredHb?.captureStalled, undefined);
  assert.equal(recoveredPulse?.captureHealthy, true);
  assert.equal(recoveredPulse?.captureStalled, false);

  // Control B: genuine static screen where capture completes & returns unchanged:true every 400ms
  let staticClock = 20_000;
  const wdStatic = new PortalCaptureWatchdog({ portalId: "ptl-static", now: () => staticClock });
  const eventsStatic: PortalStreamEvent[] = [];
  const targetStatic = {
    lastPulseSentAt: 0,
    lastSentSeq: 1,
    lastSentAt: staticClock,
    fps: 30,
    rttEwmaMs: 4,
    effectiveQuality: 85,
    qualityMode: "sharp_hold" as const,
    encoderFrames: 1,
    inputSeq: 0,
    watchdog: wdStatic,
    send: (ev: PortalStreamEvent) => eventsStatic.push(ev),
  };
  for (let elapsed = 400; elapsed <= 8_400; elapsed += 400) {
    staticClock = 20_000 + elapsed;
    wdStatic.recordSample(staticClock); // capture returned unchanged:true!
    tickPortalWatcherPulse("ptl-static", targetStatic, { width: 1024, height: 632 }, staticClock, 0);
  }
  const staticHbs = eventsStatic.filter((e): e is Extract<PortalStreamEvent, { kind: "portal_heartbeat" }> => e.kind === "portal_heartbeat");
  const staticPulses = eventsStatic.filter((e) => (e as { kind?: string }).kind === "portal_pulse") as Array<{ captureHealthy?: boolean; captureStalled?: boolean }>;
  assert.ok(staticHbs.length >= 15);
  assert.ok(staticHbs.every((h) => h.idle === true && h.captureStalled === undefined), "Genuine unchanged static screen must keep idle:true");
  assert.ok(staticPulses.every((p) => p.captureHealthy === true && p.captureStalled === false), "Genuine unchanged static screen pulses must report captureHealthy:true");
});
