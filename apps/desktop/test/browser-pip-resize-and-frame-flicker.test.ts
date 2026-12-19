import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FRAME_ASPECT_JUMP_THRESHOLD,
  FRAME_DIMENSION_CONFIRM_STREAK,
  FRAME_SCALE_DOWN_JUMP_THRESHOLD,
  FRAME_SCALE_UP_JUMP_THRESHOLD,
  RESIZE_HYSTERESIS_PX,
  createFrameDimensionGuard,
  createFrameDimensionGuardState,
  setFrameDimensionGuardExpectedTarget,
  shouldCommitResizedMeasurement,
  stepFrameDimensionGuard,
} from "../src/lib/browserPreviewGuard.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("Client-side AI Browser frame-dimension flicker guard & resize hysteresis", () => {
  test("holds single-frame abrupt scale/aspect echoes while keeping previous stable frame (even against older hostd)", () => {
    const guard = createFrameDimensionGuard();

    const f1 = guard.evaluate({ width: 1280, height: 800 });
    assert.equal(f1.accept, true);
    assert.equal(f1.reason, "initial");
    assert.deepEqual(f1.committed, { width: 1280, height: 800 });

    // 1/4-size backing echo (0.5x < 0.74)
    const echoHalf = guard.evaluate({ width: 640, height: 400 });
    assert.equal(echoHalf.accept, false);
    assert.equal(echoHalf.reason, "pending_abrupt_jump");
    assert.deepEqual(echoHalf.committed, { width: 1280, height: 800 });

    // Recovery to steady frame clears pending streak immediately
    const steady = guard.evaluate({ width: 1280, height: 800 });
    assert.equal(steady.accept, true);
    assert.equal(steady.reason, "stable");
    assert.equal(steady.state.pending, null);

    // 2x Retina backing echo (> 1.35)
    const echo2x = guard.evaluate({ width: 2560, height: 1600 });
    assert.equal(echo2x.accept, false);
    assert.equal(echo2x.reason, "pending_abrupt_jump");
    assert.deepEqual(echo2x.committed, { width: 1280, height: 800 });

    // Tall fullPage aspect jump (> 8% aspect diff)
    const echoTall = guard.evaluate({ width: 1280, height: 2200 });
    assert.equal(echoTall.accept, false);
    assert.equal(echoTall.reason, "pending_abrupt_jump");
    assert.deepEqual(echoTall.committed, { width: 1280, height: 800 });

    // Alternating chaos sequence never commits a flicker frame
    const chaosSequence = [
      { width: 640, height: 400 },
      { width: 1280, height: 800 },
      { width: 2560, height: 1600 },
      { width: 1280, height: 800 },
      { width: 520, height: 900 },
      { width: 1280, height: 800 },
    ];
    for (const frame of chaosSequence) {
      const res = guard.evaluate(frame);
      assert.deepEqual(res.committed, { width: 1280, height: 800 });
    }
  });

  test("confirms genuine unannounced remote resize after FRAME_DIMENSION_CONFIRM_STREAK consecutive matching frames", () => {
    let state = createFrameDimensionGuardState();
    state = stepFrameDimensionGuard(state, { width: 1280, height: 800 }).state;

    // Frame 1 at new genuine portrait size -> held as pending
    const d1 = stepFrameDimensionGuard(state, { width: 420, height: 840 });
    assert.equal(d1.accept, false);
    assert.equal(d1.reason, "pending_abrupt_jump");
    assert.deepEqual(d1.committed, { width: 1280, height: 800 });

    // Frame 2 matching new size (even with ±2px rounding) -> confirmed!
    const d2 = stepFrameDimensionGuard(d1.state, { width: 421, height: 840 });
    assert.equal(d2.accept, true);
    assert.equal(d2.reason, "confirmed_transition");
    assert.deepEqual(d2.committed, { width: 421, height: 840 });
    assert.equal(FRAME_DIMENSION_CONFIRM_STREAK, 2);
  });

  test("commits immediately (0-frame lag) when incoming frame matches an active client-requested portal.resize target", () => {
    let state = createFrameDimensionGuardState();
    state = stepFrameDimensionGuard(state, { width: 1280, height: 800 }).state;
    state = setFrameDimensionGuardExpectedTarget(state, { width: 390, height: 844 });

    // Unrelated backing echo while awaiting resize is still rejected!
    const badEcho = stepFrameDimensionGuard(state, { width: 640, height: 400 });
    assert.equal(badEcho.accept, false);
    assert.deepEqual(badEcho.committed, { width: 1280, height: 800 });

    // First frame matching the requested target commits immediately
    const matched = stepFrameDimensionGuard(badEcho.state, { width: 390, height: 844 });
    assert.equal(matched.accept, true);
    assert.equal(matched.reason, "matched_resize_target");
    assert.deepEqual(matched.committed, { width: 390, height: 844 });
    assert.equal(matched.state.expectedTarget, null);
  });

  test("PBT (300 runs): chaos single-frame echo bursts interleaved in steady streams cause ZERO flicker commits, while sustained genuine resizes always converge", () => {
    const gen = makeGen((rng) => {
      const baseW = rng.int(480, 1920);
      const baseH = rng.int(320, 1200);
      const burstCount = rng.int(4, 16);
      const echoes = Array.from({ length: burstCount }, () => {
        const mode = rng.pick(["half", "double", "tall", "wide"] as const);
        if (mode === "half") return { width: Math.max(64, Math.round(baseW * 0.5)), height: Math.max(40, Math.round(baseH * 0.5)) };
        if (mode === "double") return { width: baseW * 2, height: baseH * 2 };
        if (mode === "tall") return { width: baseW, height: Math.round(baseH * 2.2) };
        return { width: Math.round(baseW * 2.2), height: baseH };
      });
      const nextW = rng.int(360, 1600);
      const nextH = rng.int(360, 1200);
      return { value: { baseW, baseH, echoes, nextW, nextH }, children: () => [] };
    });

    assertProperty(
      gen,
      (c) => {
        const guard = createFrameDimensionGuard();
        assert.equal(guard.evaluate({ width: c.baseW, height: c.baseH }).accept, true);

        // Interleave every chaos echo with a steady frame -> ZERO echo commits ever allowed
        for (const echo of c.echoes) {
          const rEcho = guard.evaluate(echo);
          assert.equal(rEcho.accept, false, `Transient echo ${echo.width}x${echo.height} must never commit`);
          assert.deepEqual(rEcho.committed, { width: c.baseW, height: c.baseH });

          const rSteady = guard.evaluate({ width: c.baseW, height: c.baseH });
          assert.equal(rSteady.accept, true);
          assert.deepEqual(rSteady.committed, { width: c.baseW, height: c.baseH });
        }

        // Genuine resize sustained for FRAME_DIMENSION_CONFIRM_STREAK frames ALWAYS converges
        let lastDecision = guard.evaluate({ width: c.nextW, height: c.nextH });
        for (let i = 1; i < FRAME_DIMENSION_CONFIRM_STREAK; i += 1) {
          lastDecision = guard.evaluate({ width: c.nextW, height: c.nextH });
        }
        assert.equal(lastDecision.accept, true);
        assert.deepEqual(lastDecision.committed, { width: c.nextW, height: c.nextH });
      },
      { name: "client-frame-flicker-chaos-bursts", runs: 300 },
    );

    assert.ok(FRAME_ASPECT_JUMP_THRESHOLD > 0 && FRAME_SCALE_UP_JUMP_THRESHOLD > 1 && FRAME_SCALE_DOWN_JUMP_THRESHOLD < 1);
  });

  test("PBT (200 runs): shouldCommitResizedMeasurement suppresses sub-hysteresis scrollbar/border/DPR jitter ping-pong while committing real resizes", () => {
    assert.equal(RESIZE_HYSTERESIS_PX, 4);
    assert.equal(shouldCommitResizedMeasurement(null, { width: 960, height: 600 }), true);
    assert.equal(shouldCommitResizedMeasurement({ width: 960, height: 600 }, { width: 0, height: 600 }), false);
    assert.equal(shouldCommitResizedMeasurement({ width: 960, height: 600, dpr: 1 }, { width: 960, height: 600, dpr: 2 }), true);

    const gen = makeGen((rng) => {
      const baseW = rng.int(320, 2400);
      const baseH = rng.int(240, 1400);
      const jitterW = rng.int(-(RESIZE_HYSTERESIS_PX - 1), RESIZE_HYSTERESIS_PX - 1);
      const jitterH = rng.int(-(RESIZE_HYSTERESIS_PX - 1), RESIZE_HYSTERESIS_PX - 1);
      const realDelta = rng.int(RESIZE_HYSTERESIS_PX, 400) * rng.pick([-1, 1]);
      return { value: { baseW, baseH, jitterW, jitterH, realDelta }, children: () => [] };
    });

    assertProperty(
      gen,
      (c) => {
        const prev = { width: c.baseW, height: c.baseH, dpr: 2 };
        const jittered = {
          width: Math.max(1, c.baseW + c.jitterW),
          height: Math.max(1, c.baseH + c.jitterH),
          dpr: 2,
        };
        assert.equal(
          shouldCommitResizedMeasurement(prev, jittered),
          false,
          `Sub-hysteresis jitter (${c.jitterW}px, ${c.jitterH}px) must not trigger resize commit`,
        );

        const realNext = {
          width: Math.max(1, c.baseW + c.realDelta),
          height: c.baseH,
          dpr: 2,
        };
        if (Math.abs(realNext.width - prev.width) >= RESIZE_HYSTERESIS_PX) {
          assert.equal(
            shouldCommitResizedMeasurement(prev, realNext),
            true,
            `Genuine resize delta (${realNext.width - prev.width}px) must commit`,
          );
        }
      },
      { name: "resize-hysteresis-anti-pingpong", runs: 200 },
    );
  });

  test("Both AiBrowserFloatingPiP.tsx and AiBrowserTabPane.tsx wire createFrameDimensionGuard and RESIZE_HYSTERESIS_PX", () => {
    const pipSrc = readFileSync(path.join(DESKTOP_ROOT, "src/components/AiBrowserFloatingPiP.tsx"), "utf8");
    const tabSrc = readFileSync(path.join(DESKTOP_ROOT, "src/components/AiBrowserTabPane.tsx"), "utf8");

    assert.ok(pipSrc.includes("createFrameDimensionGuard"), "AiBrowserFloatingPiP must use createFrameDimensionGuard");
    assert.ok(pipSrc.includes("shouldCommitResizedMeasurement"), "AiBrowserFloatingPiP must guard ResizeObserver with hysteresis");
    assert.ok(pipSrc.includes("RESIZE_HYSTERESIS_PX"), "AiBrowserFloatingPiP must reference RESIZE_HYSTERESIS_PX");

    assert.ok(tabSrc.includes("createFrameDimensionGuard"), "AiBrowserTabPane must use createFrameDimensionGuard");
    assert.ok(tabSrc.includes("shouldCommitResizedMeasurement"), "AiBrowserTabPane must guard ResizeObserver & pushViewportToHost with hysteresis");
    assert.ok(tabSrc.includes("setExpectedTarget"), "AiBrowserTabPane must inform frame guard of client-requested viewport targets");
    assert.ok(tabSrc.includes("RESIZE_HYSTERESIS_PX"), "AiBrowserTabPane must reference RESIZE_HYSTERESIS_PX");
  });
});
