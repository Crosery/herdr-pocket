/**
 * Permanent P0 Hostd Regression & PBT Suite (`v0.3.46-beta.13` Track 2):
 * Verifies low-bandwidth Relay Portal H.264 bitrate cap (`600 kbps – 1.8 Mbps`, `<= 30 fps`),
 * RTT/frame-replacement adaptive step-down, high-bandwidth P2P/local preservation (`4–12 Mbps`,
 * up to `60 fps`), zero-byte static idle silence, and live transport propagation into capture args.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  PortalIdleSilenceController,
  createPortalSimRng,
  type Agent,
  type PortalFramePayload,
  type PortalStreamEvent,
} from "@herdr-pocket/protocol";
import { PortalManager } from "../src/portal/index.ts";
import {
  PORTAL_LOCAL_P2P_MAX_BITRATE_BPS,
  PORTAL_LOCAL_P2P_MAX_FPS,
  PORTAL_LOCAL_P2P_MIN_BITRATE_BPS,
  PORTAL_RELAY_CONGESTED_FPS,
  PORTAL_RELAY_MAX_BITRATE_BPS,
  PORTAL_RELAY_MAX_FPS,
  PORTAL_RELAY_MAX_WIDTH_CAP,
  PORTAL_RELAY_MIN_BITRATE_BPS,
  PORTAL_RELAY_PRESSURE_QUALITY_CAP,
  PORTAL_RELAY_PRESSURE_REPLACEMENT_RATIO,
  PORTAL_RELAY_PRESSURE_RTT_MS,
  PORTAL_RELAY_PRESSURE_WIDTH_CAP,
  PORTAL_RELAY_QUALITY_CAP,
  PORTAL_RELAY_SEVERE_FPS,
  PORTAL_RELAY_SEVERE_RTT_MS,
  buildMacCaptureCliArgs,
  computePortalFrameFingerprint,
  normalizePortalWatcherTransport,
  resolvePortalTransportBudget,
  shouldSkipIdenticalPortalFrame,
} from "../src/portal/lowBwProfile.ts";
import { MAC_SWIFT_SRC, OsCaptureDriver } from "../src/portal/osCapture.ts";

const PBT_SEEDS = 200;
const STATIC_SILENCE_FRAMES = 500;
const MOCK_VIDEO_PAYLOAD_BYTES = 18_000;
const HD_WIDTH = 1_920;
const HD_HEIGHT = 1_080;

describe("P0 Hostd Low-Bandwidth Relay Portal ABR & Zero-Byte Idle Silence", () => {
  test("resolvePortalTransportBudget enforces 600kbps–1.8Mbps / <=30fps on Relay, steps down under pressure, and keeps 4–12Mbps / 60fps on P2P & Local", () => {
    // 1. Healthy Relay (12ms Beijing Relay, 0% replacement) -> crisp text capped <= 1.8 Mbps & <= 30fps
    const healthyRelay = resolvePortalTransportBudget({
      transport: "relay",
      rttEwmaMs: 12,
      replacementRatio: 0,
      width: HD_WIDTH,
      height: HD_HEIGHT,
      requestedFps: 60,
    });
    assert.ok(healthyRelay.targetBitrateBps >= PORTAL_RELAY_MIN_BITRATE_BPS);
    assert.ok(healthyRelay.targetBitrateBps <= PORTAL_RELAY_MAX_BITRATE_BPS);
    assert.equal(healthyRelay.targetFps, PORTAL_RELAY_MAX_FPS);
    assert.equal(healthyRelay.congested, false);

    // 2. RTT pressure (>120ms) steps down Relay bitrate & FPS <= 15fps
    const rttPressuredRelay = resolvePortalTransportBudget({
      transport: "relay",
      rttEwmaMs: PORTAL_RELAY_PRESSURE_RTT_MS + 40,
      replacementRatio: 0.05,
      width: HD_WIDTH,
      height: HD_HEIGHT,
      requestedFps: 30,
    });
    assert.equal(rttPressuredRelay.congested, true);
    assert.ok(rttPressuredRelay.targetBitrateBps < healthyRelay.targetBitrateBps);
    assert.ok(rttPressuredRelay.targetBitrateBps >= PORTAL_RELAY_MIN_BITRATE_BPS);
    assert.ok(rttPressuredRelay.targetFps <= PORTAL_RELAY_CONGESTED_FPS);

    // 3. Replacement ratio pressure (>20%) steps down Relay bitrate & FPS even when RTT looks low
    const repPressuredRelay = resolvePortalTransportBudget({
      transport: "relay",
      rttEwmaMs: 25,
      replacementRatio: PORTAL_RELAY_PRESSURE_REPLACEMENT_RATIO + 0.08,
      width: HD_WIDTH,
      height: HD_HEIGHT,
      requestedFps: 30,
    });
    assert.equal(repPressuredRelay.congested, true);
    assert.ok(repPressuredRelay.targetBitrateBps < healthyRelay.targetBitrateBps);
    assert.ok(repPressuredRelay.targetFps <= PORTAL_RELAY_CONGESTED_FPS);

    // 4. Severe pressure (>220ms RTT or >=35% replacement) steps down further to <= 10fps
    const severeRelay = resolvePortalTransportBudget({
      transport: "relay",
      rttEwmaMs: PORTAL_RELAY_SEVERE_RTT_MS + 60,
      replacementRatio: 0.45,
      width: HD_WIDTH,
      height: HD_HEIGHT,
      requestedFps: 30,
    });
    assert.equal(severeRelay.severe, true);
    assert.ok(severeRelay.targetBitrateBps <= rttPressuredRelay.targetBitrateBps);
    assert.ok(severeRelay.targetBitrateBps >= PORTAL_RELAY_MIN_BITRATE_BPS);
    assert.ok(severeRelay.targetFps <= PORTAL_RELAY_SEVERE_FPS);

    // 5. P2P & Local retain high-bandwidth crisp budget (4–12 Mbps, up to 60fps)
    for (const transport of ["p2p", "local"] as const) {
      const hi = resolvePortalTransportBudget({
        transport,
        rttEwmaMs: 35,
        replacementRatio: 0,
        width: HD_WIDTH,
        height: HD_HEIGHT,
        requestedFps: 60,
      });
      assert.ok(hi.targetBitrateBps >= PORTAL_LOCAL_P2P_MIN_BITRATE_BPS);
      assert.ok(hi.targetBitrateBps <= PORTAL_LOCAL_P2P_MAX_BITRATE_BPS);
      assert.equal(hi.targetFps, PORTAL_LOCAL_P2P_MAX_FPS);
    }

    // 6. Wire transport normalization always trusts host-side Relay socket over untrusted hint
    assert.equal(normalizePortalWatcherTransport("p2p", false), "relay");
    assert.equal(normalizePortalWatcherTransport("local", false), "relay");
    assert.equal(normalizePortalWatcherTransport("webrtc-p2p", true), "p2p");
    assert.equal(normalizePortalWatcherTransport("local", true, true), "local");

    // 7. 200-seed deterministic PBT across random resolutions, RTTs, replacement ratios & FPS
    for (let seed = 1; seed <= PBT_SEEDS; seed += 1) {
      const rng = createPortalSimRng(0xb130_a8f0 ^ seed);
      const width = Math.round(640 + rng() * 2_560);
      const height = Math.round(480 + rng() * 1_440);
      const requestedFps = Math.round(5 + rng() * 115);
      const rttEwmaMs = Math.round(rng() * 400);
      const replacementRatio = rng();

      const relayBudget = resolvePortalTransportBudget({ transport: "relay", rttEwmaMs, replacementRatio, width, height, requestedFps });
      const p2pBudget = resolvePortalTransportBudget({ transport: "p2p", rttEwmaMs, replacementRatio, width, height, requestedFps });

      assert.ok(relayBudget.targetBitrateBps >= PORTAL_RELAY_MIN_BITRATE_BPS && relayBudget.targetBitrateBps <= PORTAL_RELAY_MAX_BITRATE_BPS);
      assert.ok(relayBudget.targetFps >= 1 && relayBudget.targetFps <= PORTAL_RELAY_MAX_FPS);
      assert.ok(p2pBudget.targetBitrateBps >= PORTAL_LOCAL_P2P_MIN_BITRATE_BPS && p2pBudget.targetBitrateBps <= PORTAL_LOCAL_P2P_MAX_BITRATE_BPS);
      assert.ok(p2pBudget.targetFps >= 1 && p2pBudget.targetFps <= PORTAL_LOCAL_P2P_MAX_FPS);
      assert.ok(relayBudget.targetBitrateBps < p2pBudget.targetBitrateBps, `seed=${seed}: Relay cap must stay strictly below P2P budget`);
    }
  });

  test("shouldSkipIdenticalPortalFrame + PortalIdleSilenceController emit strictly 0 B/s on static screen and wake instantly on change or forced IDR", () => {
    const rawA = Buffer.alloc(MOCK_VIDEO_PAYLOAD_BYTES, 0x41);
    const rawB = Buffer.alloc(MOCK_VIDEO_PAYLOAD_BYTES, 0x42);
    const frameA: PortalFramePayload = {
      portalId: "ptl-idle",
      seq: 1,
      mime: "image/jpeg",
      data: "",
      rawBytes: rawA,
      byteLength: rawA.byteLength,
      width: HD_WIDTH,
      height: HD_HEIGHT,
      at: 1_000,
    };
    const frameB: PortalFramePayload = { ...frameA, seq: 2, rawBytes: rawB, byteLength: rawB.byteLength };
    const fpA = computePortalFrameFingerprint(frameA);
    const fpB = computePortalFrameFingerprint(frameB);
    assert.notEqual(fpA, fpB);

    // 1. Fingerprint-only mode: initial frame emits, 500 identical static frames emit strictly 0 bytes!
    assert.equal(shouldSkipIdenticalPortalFrame({ allowDedup: true, previousFingerprint: undefined, currentFingerprint: fpA }), false);
    let staticBytesEmitted = 0;
    for (let i = 0; i < STATIC_SILENCE_FRAMES; i += 1) {
      const skipped = shouldSkipIdenticalPortalFrame({ allowDedup: true, previousFingerprint: fpA, currentFingerprint: fpA });
      assert.equal(skipped, true);
      if (!skipped) staticBytesEmitted += rawA.byteLength;
    }
    assert.equal(staticBytesEmitted, 0, "500 unchanged static frames MUST emit strictly 0 bytes");

    // Forced keyframe or changed pixel fingerprint immediately wakes!
    assert.equal(shouldSkipIdenticalPortalFrame({ allowDedup: true, previousFingerprint: fpA, currentFingerprint: fpA, forceKeyframe: true }), false);
    assert.equal(shouldSkipIdenticalPortalFrame({ allowDedup: true, previousFingerprint: fpA, currentFingerprint: fpB }), false);

    // 2. Video cadence mode coupled with PortalIdleSilenceController: IDR + 2 sharpening passes -> 0 B/s idle silence!
    const cadence = new PortalIdleSilenceController();
    assert.equal(shouldSkipIdenticalPortalFrame({ allowDedup: true, previousFingerprint: undefined, currentFingerprint: fpA, forceKeyframe: true, idleController: cadence }), false);
    assert.equal(shouldSkipIdenticalPortalFrame({ allowDedup: true, previousFingerprint: fpA, currentFingerprint: fpA, idleController: cadence }), false);
    assert.equal(shouldSkipIdenticalPortalFrame({ allowDedup: true, previousFingerprint: fpA, currentFingerprint: fpA, idleController: cadence }), false);
    let videoIdleBytes = 0;
    for (let i = 0; i < STATIC_SILENCE_FRAMES; i += 1) {
      const skipped = shouldSkipIdenticalPortalFrame({ allowDedup: true, previousFingerprint: fpA, currentFingerprint: fpA, idleController: cadence });
      if (!skipped) videoIdleBytes += rawA.byteLength;
    }
    assert.equal(videoIdleBytes, 0, "post-sharpening H.264 idle silence MUST emit strictly 0 bytes");
    assert.equal(cadence.isIdleSilent(), true);

    // 3. [QA P1-3] Full-buffer lossless hash: 16 KB JPEG differing by ONLY 2 middle bytes MUST NOT collide!
    const jpeg16kA = Buffer.alloc(16 * 1024, 0x55);
    const jpeg16kB = Buffer.from(jpeg16kA);
    jpeg16kB[4096] = 0xaa;
    jpeg16kB[4097] = 0xbb;
    const fp16kA = computePortalFrameFingerprint({ ...frameA, rawBytes: jpeg16kA, byteLength: jpeg16kA.byteLength });
    const fp16kB = computePortalFrameFingerprint({ ...frameA, rawBytes: jpeg16kB, byteLength: jpeg16kB.byteLength });
    assert.notEqual(fp16kA, fp16kB, "2-byte mid-buffer mutation in 16KB JPEG MUST produce distinct full-buffer SHA-256 fingerprint");
    assert.equal(shouldSkipIdenticalPortalFrame({ allowDedup: true, previousFingerprint: fp16kA, currentFingerprint: fp16kB, mime: "image/jpeg" }), false);
    assert.equal(shouldSkipIdenticalPortalFrame({ allowDedup: true, previousFingerprint: fp16kA, currentFingerprint: fp16kA, mime: "image/jpeg" }), true);

    // 4. [QA P1-3] Non-IDR inter-frame H.264/HEVC video units MUST NEVER be dropped by byte fingerprint!
    for (const mime of ["video/h264", "video/hevc"] as const) {
      assert.equal(
        shouldSkipIdenticalPortalFrame({
          allowDedup: true,
          previousFingerprint: fpA,
          currentFingerprint: fpA,
          mime,
          keyframe: false,
        }),
        false,
        `non-IDR ${mime} P-frame must never be dropped by byte fingerprint (protects reference chain)`,
      );
    }
  });

  test("PortalManager propagates transport bitrate/FPS into capture CLI args and keeps static Relay stream at 0 duplicate bytes beyond 2.8s", async (t) => {
    const capturedMacArgs: string[][] = [];
    const staticBytes = Buffer.from("static-portal-frame-payload-0123456789");
    const fakeAgent = {
      key: "host-lowbw/hc:a1",
      name: "a1",
      tool: "shell",
      status: "idle",
      hostId: "host-lowbw",
      cwd: "/workspace/demo",
    } as unknown as Agent;

    const binDir = mkdtempSync(join(tmpdir(), "hp-portal-lowbw-"));
    writeFileSync(join(binDir, "hp-mac-portal-v3"), "");
    t.after(() => rmSync(binDir, { recursive: true, force: true }));
    const mgr = new PortalManager({
      hostId: () => "host-lowbw",
      getAgents: () => [fakeAgent],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => true,
      onPortalEvent: () => {},
      captureDeps: {
        platform: "darwin",
        binDir,
        hasCmd: () => true,
        pathExists: () => true,
        execBin: async (_cmd, args) => {
          if (args[0] === "list") {
            return {
              code: 0,
              stderr: "",
              stdout: Buffer.from(
                JSON.stringify([{ id: "screen:0", appName: "macOS", title: "Desktop", isScreen: true, bounds: { x: 0, y: 0, width: HD_WIDTH, height: HD_HEIGHT } }]),
              ),
            };
          }
          if (args[0] === "capture") {
            capturedMacArgs.push([...args]);
            if (capturedMacArgs.length === 1) {
              return { code: 0, stderr: `codec:h264\nkeyframe:1\nseq:1\ndims:${HD_WIDTH}x${HD_HEIGHT}\n`, stdout: staticBytes };
            }
            return { code: 0, stderr: `unchanged\ncodec:h264\nseq:1\ndims:${HD_WIDTH}x${HD_HEIGHT}\n`, stdout: Buffer.alloc(0) };
          }
          return { code: 0, stderr: "", stdout: Buffer.alloc(0) };
        },
      },
    });
    t.after(() => mgr.stop());

    const opened = await mgr.openPortal({ agentKey: fakeAgent.key, kind: "window", windowId: "screen:0" });
    capturedMacArgs.length = 0;

    // 1. Relay watcher receives <= 1.8 Mbps bitrate & <= 30fps even when viewer asks for 60fps
    const relayEvents: PortalStreamEvent[] = [];
    const stopRelay = mgr.subscribe(
      "sub-relay",
      { portalId: opened.item.id, fps: 60, maxWidth: HD_WIDTH, quality: 85, binaryFrames: true, videoCodecs: ["h264"], transport: "relay" },
      (ev) => relayEvents.push(ev),
    );
    await new Promise((r) => setTimeout(r, 80));
    stopRelay();

    assert.ok(capturedMacArgs.length >= 1, "expected capture invocation for Relay watcher");
    const relayArgs = capturedMacArgs[0]!;
    const relayFpsArg = Number(relayArgs[5]);
    const relayBitrateArg = Number(relayArgs[10]);
    assert.ok(relayFpsArg <= PORTAL_RELAY_MAX_FPS, `Relay capture fps=${relayFpsArg} must be <= ${PORTAL_RELAY_MAX_FPS}`);
    assert.ok(
      relayBitrateArg >= PORTAL_RELAY_MIN_BITRATE_BPS && relayBitrateArg <= PORTAL_RELAY_MAX_BITRATE_BPS,
      `Relay H.264 targetBitrate=${relayBitrateArg} must stay in [600kbps, 1.8Mbps]`,
    );

    // 2. P2P watcher receives >= 4 Mbps high-bandwidth bitrate & 60fps
    capturedMacArgs.length = 0;
    const stopP2p = mgr.subscribe(
      "sub-p2p",
      { portalId: opened.item.id, fps: 60, maxWidth: HD_WIDTH, quality: 85, binaryFrames: true, videoCodecs: ["h264"], transport: "p2p" },
      () => {},
    );
    await new Promise((r) => setTimeout(r, 80));
    stopP2p();

    assert.ok(capturedMacArgs.length >= 1, "expected capture invocation for P2P watcher");
    const p2pArgs = capturedMacArgs[0]!;
    const p2pFpsArg = Number(p2pArgs[5]);
    const p2pBitrateArg = Number(p2pArgs[10]);
    assert.equal(p2pFpsArg, 60);
    assert.ok(
      p2pBitrateArg >= PORTAL_LOCAL_P2P_MIN_BITRATE_BPS && p2pBitrateArg <= PORTAL_LOCAL_P2P_MAX_BITRATE_BPS,
      `P2P H.264 targetBitrate=${p2pBitrateArg} must stay in [4Mbps, 12Mbps]`,
    );

    // 3. Static screen dedup emits strictly 1 initial frame & 0 duplicate frames across subsequent captures
    const relayFrames = relayEvents.filter((e) => e.kind === "portal_frame");
    assert.equal(relayFrames.length, 1, "static Relay stream must never resend identical frame payload");

    // 4. Verify CLI arg builder and thread-safe Swift VideoToolbox bitrate + DataRateLimits wiring
    const built = buildMacCaptureCliArgs("screen:0", {
      maxWidth: 1600,
      quality: 72,
      showCursor: true,
      fps: 30,
      preferredVideoCodec: "h264",
      forceKeyframe: true,
      targetBitrateBps: 1_200_000,
    });
    assert.equal(built[10], "1200000");
    assert.match(MAC_SWIFT_SRC, /func updateBitrate\(_ nextBitrate: Int\)\s*\{\s*guard nextBitrate > 0 else \{ return \}\s*lock\.lock\(\)\s*defer \{ lock\.unlock\(\) \}/);
    assert.match(MAC_SWIFT_SRC, /kVTCompressionPropertyKey_DataRateLimits/);
  });

  test("pendingKeyframe JPEG fallback is never dropped by dedup, CDP browser stream obeys Relay low-BW caps, and OsCaptureDriver separates bitrate inflightKeys", async (t) => {
    // 1. [QA P1-3] pendingKeyframe JPEG fallback with identical bytes MUST be delivered and cleared ONLY after send!
    const identicalJpeg = Buffer.from("identical-recovery-jpeg-bytes");
    let captureNum = 0;
    const fakeAgent = { key: "host-k/hc:a1", name: "a1", tool: "shell", status: "idle", hostId: "host-k", cwd: "/workspace/demo" } as unknown as Agent;
    const binDir = mkdtempSync(join(tmpdir(), "hp-portal-p1-"));
    writeFileSync(join(binDir, "hp-mac-portal-v3"), "");
    t.after(() => rmSync(binDir, { recursive: true, force: true }));
    const mgr = new PortalManager({
      hostId: () => "host-k",
      getAgents: () => [fakeAgent],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => true,
      onPortalEvent: () => {},
      captureDeps: {
        platform: "darwin",
        binDir,
        hasCmd: () => true,
        pathExists: () => true,
        execBin: async (_cmd, args) => {
          if (args[0] === "list") {
            return { code: 0, stderr: "", stdout: Buffer.from(JSON.stringify([{ id: "screen:0", appName: "macOS", title: "Desktop", isScreen: true, bounds: { x: 0, y: 0, width: HD_WIDTH, height: HD_HEIGHT } }])) };
          }
          if (args[0] === "capture") {
            captureNum += 1;
            return { code: 0, stderr: `seq:${captureNum}\ndims:${HD_WIDTH}x${HD_HEIGHT}\n`, stdout: identicalJpeg };
          }
          return { code: 0, stderr: "", stdout: Buffer.alloc(0) };
        },
      },
    });
    t.after(() => mgr.stop());
    const opened = await mgr.openPortal({ agentKey: fakeAgent.key, kind: "window", windowId: "screen:0" });
    const frames: PortalStreamEvent[] = [];
    const stop = mgr.subscribe("sub-pli", { portalId: opened.item.id, fps: 30, maxWidth: 1600, quality: 72, binaryFrames: true, videoCodecs: ["h264"], transport: "relay" }, (ev) => {
      if (ev.kind === "portal_frame") frames.push(ev);
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(frames.length, 1, "initial JPEG fallback emitted");
    // Request explicit keyframe while screen bytes remain identical -> MUST deliver recovery frame (not drop via dedup!)
    await mgr.sendInput(opened.item.id, { type: "config", keyframe: true }, undefined);
    await new Promise((r) => setTimeout(r, 80));
    stop();
    assert.ok(frames.length >= 2, `forced keyframe JPEG fallback MUST NOT be silently dropped by dedup (got ${frames.length})`);

    // 2. [QA P1-3] CDP browser stream (`computeBestBrowserScreencastConfig`) enforces Relay low-BW caps & RTT step-down!
    const stopBrowserRelay = mgr.subscribe("sub-br-relay", { portalId: "br-1", fps: 60, maxWidth: 2560, quality: 90, transport: "relay" }, () => {});
    const cfgHealthy = (mgr as unknown as { computeBestBrowserScreencastConfig: (id: string) => { maxWidth: number; quality: number } | null }).computeBestBrowserScreencastConfig("br-1");
    assert.ok(cfgHealthy);
    assert.ok(cfgHealthy.maxWidth <= PORTAL_RELAY_MAX_WIDTH_CAP, `Relay browser maxWidth=${cfgHealthy.maxWidth} must be <= ${PORTAL_RELAY_MAX_WIDTH_CAP}`);
    assert.ok(cfgHealthy.quality <= PORTAL_RELAY_QUALITY_CAP, `Relay browser quality=${cfgHealthy.quality} must be <= ${PORTAL_RELAY_QUALITY_CAP}`);

    const watcher = (mgr as unknown as { streamWatchers: Map<string, { rttEwmaMs: number }> }).streamWatchers.get("sub-br-relay")!;
    watcher.rttEwmaMs = PORTAL_RELAY_PRESSURE_RTT_MS + 40;
    const cfgPressured = (mgr as unknown as { computeBestBrowserScreencastConfig: (id: string) => { maxWidth: number; quality: number } | null }).computeBestBrowserScreencastConfig("br-1");
    assert.ok(cfgPressured);
    assert.ok(cfgPressured.maxWidth <= PORTAL_RELAY_PRESSURE_WIDTH_CAP);
    assert.ok(cfgPressured.quality <= PORTAL_RELAY_PRESSURE_QUALITY_CAP);
    stopBrowserRelay();

    // 3. [QA P2-1] OsCaptureDriver separates inflightKey by targetBitrateBps AND single-flights cold ensureMacHelper
    const seenBitrates: string[] = [];
    const driver = new OsCaptureDriver({
      platform: "darwin",
      binDir,
      hasCmd: () => true,
      pathExists: () => true,
      execBin: async (_cmd, args) => {
        if (args[0] === "capture") {
          seenBitrates.push(args[10] ?? "0");
          await new Promise((r) => setTimeout(r, 25));
          return { code: 0, stderr: "codec:h264\nkeyframe:1\ndims:1280x720\n", stdout: Buffer.from("nal") };
        }
        return { code: 0, stderr: "", stdout: Buffer.alloc(0) };
      },
    });
    t.after(() => driver.dispose());
    await Promise.all([
      driver.captureWindow("screen:0", { maxWidth: 1280, quality: 72, fps: 30, preferredVideoCodec: "h264", forceKeyframe: true, targetBitrateBps: 1_200_000 }),
      driver.captureWindow("screen:0", { maxWidth: 1280, quality: 72, fps: 30, preferredVideoCodec: "h264", forceKeyframe: true, targetBitrateBps: 8_000_000 }),
    ]);
    assert.deepEqual(seenBitrates.sort(), ["1200000", "8000000"], "Relay & P2P concurrent captures MUST NOT coalesce onto a single wrong-bitrate inflightKey");
  });
});
