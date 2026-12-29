import assert from "node:assert/strict";
import test from "node:test";
import {
  PORTAL_FREEZE_AUTO_RECOVER_MS,
  PORTAL_FREEZE_VIDEO_LOST_MS,
  PORTAL_PULSE_INTERVAL_MS,
  type PortalInputAction,
} from "@herdr-pocket/protocol";
import { PORTAL_FREEZE_MAX_AUTO_REBUILDS, PortalFreezeWatch } from "../src/lib/portalFreezeWatch";
import { createConfigOnlyPortalInputSender } from "../src/lib/portalStageResilience";

function stalledViewer() {
  const portalId = "ptl-cu-example";
  let now = PORTAL_PULSE_INTERVAL_MS;
  let encoderFrames = 0;
  const sent: PortalInputAction[] = [];
  let stills = 0;
  const send = createConfigOnlyPortalInputSender({
    hostId: "host", portalId, nowMs: () => now,
    send: async (_host, _portal, action) => { sent.push(action); },
    captureFallback: async () => { stills++; },
  });
  const pending: Promise<void>[] = [];
  const watch = new PortalFreezeWatch({
    portalId, nowMs: now,
    callbacks: { onRebuildSurface: (_epoch, _cause, config) => pending.push(send(config)) },
  });
  const paint = () => {
    watch.recordPacketReceived(now);
    watch.recordRenderedFrame(now);
  };
  const advance = (duration: number) => {
    const end = now + duration;
    while (now < end) {
      now = Math.min(end, now + PORTAL_PULSE_INTERVAL_MS);
      encoderFrames += 1;
      watch.recordPulse({ kind: "portal_pulse", portalId, encoderFrames, inputSeq: 0, mode: "sharp_hold", at: now }, now);
    }
    return watch.evaluate(now);
  };
  return { watch, advance, paint, sent, pending, stills: () => stills, now: () => now };
}

test("T-063: advancing encoder without delivered video switches the PiP subscription to images, not another video-only request", async () => {
  const viewer = stalledViewer();
  viewer.paint();
  const noticeAt = PORTAL_PULSE_INTERVAL_MS * 2 + PORTAL_FREEZE_VIDEO_LOST_MS;
  assert.equal(viewer.advance(noticeAt).cause, "video_lost");
  assert.equal(viewer.advance(PORTAL_FREEZE_AUTO_RECOVER_MS - noticeAt).rebuilt, true);
  await Promise.all(viewer.pending);
  assert.deepEqual(viewer.sent, [{ type: "config", keyframe: true, videoCodecs: [] }]);
  assert.equal(viewer.stills(), 1);
});

test("T-063: one RPC still per rebuild clears the banner but cannot keep resetting the retry budget", () => {
  const viewer = stalledViewer();
  for (let attempt = 0; attempt < PORTAL_FREEZE_MAX_AUTO_REBUILDS; attempt++) {
    const wait = PORTAL_FREEZE_AUTO_RECOVER_MS * (2 ** attempt);
    if (attempt > 0) assert.equal(viewer.advance(PORTAL_FREEZE_AUTO_RECOVER_MS).rebuilt, false);
    const result = viewer.advance(attempt ? wait - PORTAL_FREEZE_AUTO_RECOVER_MS : wait);
    assert.equal(result.cause, "video_lost");
    assert.equal(result.rebuilt, true);
    viewer.paint();
    assert.equal(viewer.watch.banner, null);
  }
  assert.equal(viewer.advance(PORTAL_FREEZE_AUTO_RECOVER_MS * 2 ** PORTAL_FREEZE_MAX_AUTO_REBUILDS).rebuilt, false);
  viewer.paint();
  assert.equal(viewer.advance(PORTAL_FREEZE_AUTO_RECOVER_MS).rebuilt, true, "continued painting restores first-attempt recovery");
  viewer.watch.recordManualReconnect(viewer.now());
  assert.equal(viewer.advance(PORTAL_FREEZE_AUTO_RECOVER_MS).rebuilt, true, "manual reconnect resets retry state");
});
