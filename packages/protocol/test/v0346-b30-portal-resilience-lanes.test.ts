/**
 * Permanent deterministic regression suite for B-13 & R-02 protocol SSOT invariants
 * (`packages/protocol/src/portalResilience.ts`):
 * - Interactive input failover budget strictly below blackhole threshold
 * - Backpressure byte watermarks strictly below 16 MiB wire ceiling
 * - Priority lane classification for interactive vs control vs ack inputs
 * - Deterministic adaptive slow-network degradation ladder & `sharp_hold` resolution lock
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  PORTAL_ADAPTIVE_DEGRADE_LADDER,
  PORTAL_BACKPRESSURE_CRITICAL_BYTES,
  PORTAL_BACKPRESSURE_HIGH_WATER_BYTES,
  PORTAL_BACKPRESSURE_LOW_WATER_BYTES,
  PORTAL_INPUT_BLACKHOLE_MS,
  PORTAL_INPUT_RECOVERY_COOLDOWN_MS,
  PORTAL_INTERACTIVE_INPUT_FAILOVER_MS,
  PORTAL_VIDEO_MAX_PAYLOAD_BYTES,
  classifyPortalInputLane,
  resolveAdaptivePortalTier,
} from "../src/index.ts";

test("B-13 protocol timing & backpressure invariants stay strictly ordered below wire ceilings", () => {
  assert.ok(
    PORTAL_INTERACTIVE_INPUT_FAILOVER_MS > 0 && PORTAL_INTERACTIVE_INPUT_FAILOVER_MS < PORTAL_INPUT_BLACKHOLE_MS,
    "interactive failover must trigger strictly before 1.8s blackhole threshold",
  );
  assert.ok(PORTAL_INPUT_RECOVERY_COOLDOWN_MS >= PORTAL_INPUT_BLACKHOLE_MS);
  assert.ok(PORTAL_BACKPRESSURE_LOW_WATER_BYTES > 0);
  assert.ok(PORTAL_BACKPRESSURE_LOW_WATER_BYTES < PORTAL_BACKPRESSURE_HIGH_WATER_BYTES);
  assert.ok(PORTAL_BACKPRESSURE_HIGH_WATER_BYTES < PORTAL_BACKPRESSURE_CRITICAL_BYTES);
  assert.ok(
    PORTAL_BACKPRESSURE_CRITICAL_BYTES < PORTAL_VIDEO_MAX_PAYLOAD_BYTES,
    "critical backpressure threshold must shed frames well before 16 MiB wire limit",
  );
});

test("classifyPortalInputLane strictly separates human interactive input from frame ACKs and control RPCs", () => {
  assert.equal(classifyPortalInputLane({ type: "pointer", action: "click", nx: 0.5, ny: 0.5 }), "interactive");
  assert.equal(classifyPortalInputLane({ type: "key", key: "Enter", action: "press" }), "interactive");
  assert.equal(classifyPortalInputLane({ type: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 120 }), "interactive");
  assert.equal(classifyPortalInputLane({ type: "text", text: "你好" }), "interactive");
  assert.equal(classifyPortalInputLane({ type: "ack", seq: 42 }), "ack");
  assert.equal(classifyPortalInputLane({ type: "config", fps: 20 }), "control");
  assert.equal(classifyPortalInputLane({ type: "clipboard", action: "get" }), "control");
  assert.equal(classifyPortalInputLane(null), "control");
});

test("resolveAdaptivePortalTier degrades monotonically under slow networks while honoring sharp_hold resolution lock", () => {
  assert.ok(PORTAL_ADAPTIVE_DEGRADE_LADDER.length >= 4);
  const full = resolveAdaptivePortalTier({ level: 0, presetMaxWidth: 1440, presetQuality: 78, presetFps: 30 });
  assert.deepEqual(full, { level: 0, maxWidth: 1440, quality: 78, fps: 30 });

  let prevW = full.maxWidth;
  let prevQ = full.quality;
  let prevFps = full.fps;
  for (let lvl = 1; lvl < PORTAL_ADAPTIVE_DEGRADE_LADDER.length; lvl += 1) {
    const step = resolveAdaptivePortalTier({ level: lvl, presetMaxWidth: 1440, presetQuality: 78, presetFps: 30 });
    assert.ok(step.maxWidth <= prevW && step.quality <= prevQ && step.fps <= prevFps);
    prevW = step.maxWidth;
    prevQ = step.quality;
    prevFps = step.fps;
  }

  // sharp_hold MUST lock resolution and quality while shedding FPS only
  const sharp = resolveAdaptivePortalTier({
    level: 3,
    presetMaxWidth: 2048,
    presetQuality: 88,
    presetFps: 20,
    sharpHold: true,
  });
  assert.equal(sharp.maxWidth, 2048);
  assert.equal(sharp.quality, 88);
  assert.ok(sharp.fps < 20);
});
