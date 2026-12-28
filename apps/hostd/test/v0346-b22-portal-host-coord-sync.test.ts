/**
 * Permanent Regression & Seeded PBT Suite (T-043):
 * Host Remote Desktop coordinate synchronization across Retina 2x/3x, multi-display non-zero
 * `(originX, originY)` bounds, live capture bounds tracking, edge interior clamping, and
 * macOS/Windows native helper sync.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { assertProperty, gen } from "../../../tests/_pbt.ts";
import { MAC_SWIFT_SRC, OsCaptureDriver } from "../src/portal/osCapture.ts";
import { WIN_CS_SRC } from "../src/portal/osCaptureWin.ts";
import {
  DEFAULT_PORTAL_FALLBACK_BOUNDS,
  PortalTargetBoundsTracker,
  mapHostPointToNormalized,
  mapNormalizedToHostBounds,
  normalizePortalUnitCoord,
  resolveDisplayScaleFromCapture,
} from "../src/portal/portalCoordMap.ts";

describe("T-043 Host Portal Coordinate Synchronization", () => {
  test("1. Seeded PBT: mapNormalizedToHostBounds <-> mapHostPointToNormalized round-trips <= 0.5px across multi-display negative/positive origins & Retina resolutions", () => {
    const scenarioGen = gen.record({
      originX: gen.int(-3840, 3840),
      originY: gen.int(-2160, 2160),
      width: gen.int(320, 5120),
      height: gen.int(240, 2880),
      ux: gen.float(0, 1),
      uy: gen.float(0, 1),
    });

    assertProperty(
      scenarioGen,
      ({ originX, originY, width, height, ux, uy }) => {
        const bounds = { x: originX, y: originY, width, height };
        const hostPt = mapNormalizedToHostBounds(ux, uy, bounds);

        // Strict interior clamping: clicks at nx=1.0 or ny=1.0 never spill onto adjacent displays
        assert.ok(hostPt.x >= originX && hostPt.x <= originX + width - 1, `x=${hostPt.x} out of [${originX}, ${originX + width - 1}]`);
        assert.ok(hostPt.y >= originY && hostPt.y <= originY + height - 1, `y=${hostPt.y} out of [${originY}, ${originY + height - 1}]`);
        assert.equal(Object.is(hostPt.x, -0), false);
        assert.equal(Object.is(hostPt.y, -0), false);

        // Inverse map -> forward map exact round-trip (<= 0.5px, exact 0px for interior integer pixels)
        const targetHostX = originX + Math.min(width - 1, Math.floor(ux * width));
        const targetHostY = originY + Math.min(height - 1, Math.floor(uy * height));
        const norm = mapHostPointToNormalized(targetHostX, targetHostY, bounds);
        assert.equal(norm.inside, true);
        assert.ok(norm.nx >= 0 && norm.nx <= 1);
        assert.ok(norm.ny >= 0 && norm.ny <= 1);

        const roundTrip = mapNormalizedToHostBounds(norm.nx, norm.ny, bounds);
        assert.ok(
          Math.abs(roundTrip.x - targetHostX) <= 0.5,
          `host X drift > 0.5px: ${targetHostX} -> ${norm.nx} -> ${roundTrip.x} (bounds=${JSON.stringify(bounds)})`,
        );
        assert.ok(
          Math.abs(roundTrip.y - targetHostY) <= 0.5,
          `host Y drift > 0.5px: ${targetHostY} -> ${norm.ny} -> ${roundTrip.y} (bounds=${JSON.stringify(bounds)})`,
        );

        // Out-of-bounds host cursor reports inside=false while clamping safely to [0, 1]
        const outside = mapHostPointToNormalized(originX - 25, originY + height + 25, bounds);
        assert.equal(outside.inside, false);
        assert.equal(outside.nx, 0);
        assert.equal(outside.ny, 1);
      },
      { name: "host-portal-coord-roundtrip", seed: 4301, runs: 320 },
    );

    // Degenerate / non-finite values never emit NaN or spill out of bounds
    assert.equal(normalizePortalUnitCoord(Number.NaN), 0.5);
    assert.equal(normalizePortalUnitCoord(Number.POSITIVE_INFINITY), 0.5);
    assert.deepEqual(mapNormalizedToHostBounds(1, 1, { x: -1920, y: 0, width: 1920, height: 1080 }), { x: -1, y: 1079 });
    assert.deepEqual(mapNormalizedToHostBounds(0.5, 0.5, null), {
      x: Math.round(DEFAULT_PORTAL_FALLBACK_BOUNDS.width / 2),
      y: Math.round(DEFAULT_PORTAL_FALLBACK_BOUNDS.height / 2),
    });
  });

  test("2. resolveDisplayScaleFromCapture preserves 1x, 1.5x, 2x, and 3x HiDPI scales cleanly", () => {
    assert.equal(resolveDisplayScaleFromCapture(1920, 1920, 1080), 1);
    assert.equal(resolveDisplayScaleFromCapture(2880, 1920, 1080), 1.5);
    assert.equal(resolveDisplayScaleFromCapture(3456, 1728, 1117), 2);
    assert.equal(resolveDisplayScaleFromCapture(4536, 1512, 982), 3);
    // ABR downscaled capture retains prior 2x scale while logical bounds remain stable
    assert.equal(resolveDisplayScaleFromCapture(1280, 1728, 1117, 1728, 1117, 2), 2);
  });

  test("3. OsCaptureDriver records live screen/window capture bounds and prevents stale 1280x800 fallback on multi-monitor & ultrawide macOS hosts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-t043-oscap-"));
    const fakeHelper = join(tmp, "hp-mac-portal-v3");
    writeFileSync(fakeHelper, "#!/bin/sh\n", "utf8");
    const calls: Array<{ args: string[] }> = [];
    let currentBounds = { x: -3440, y: -120, width: 3440, height: 1440 };

    const driver = new OsCaptureDriver({
      platform: "darwin",
      binDir: tmp,
      portalBridgeSocket: join(tmp, "missing-bridge.sock"),
      hasCmd: (c) => c === "swiftc",
      execBin: async (_cmd, args) => {
        calls.push({ args });
        if (args[0] === "list") {
          // Simulate degraded list output omitting screen:1 bounds (previously triggered 1280x800 fallback!)
          return {
            code: 0,
            stdout: Buffer.from(
              JSON.stringify([{ id: "screen:0", appName: "macOS 桌面", title: "主屏幕", isScreen: true }]),
            ),
            stderr: "",
          };
        }
        if (args[0] === "capture") {
          const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
          return {
            code: 0,
            stdout: fakeJpeg,
            stderr: `dims:1720x720\nbounds:${currentBounds.x},${currentBounds.y},${currentBounds.width},${currentBounds.height}\ncursor:0.5000,0.5000,1\nseq:11\n`,
          };
        }
        if (args[0] === "click") {
          return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
        }
        return { code: 1, stdout: Buffer.alloc(0), stderr: "err" };
      },
    });

    try {
      const cap = await driver.captureWindow("screen:1", { maxWidth: 1720, quality: 72 });
      assert.ok(cap, "captureWindow must succeed");
      assert.deepEqual(cap.bounds, currentBounds);

      await driver.injectInput("screen:1", { type: "pointer", action: "click", nx: 0.75, ny: 0.25 });
      const firstClick = calls.filter((c) => c.args[0] === "click").at(-1);
      assert.ok(firstClick, "click must be sent to mac helper");
      // -3440 + 0.75 * 3440 = -860; -120 + 0.25 * 1440 = 240
      assert.equal(firstClick.args[1], "-860");
      assert.equal(firstClick.args[2], "240");

      // Edge click at (1.0, 1.0) stays strictly inside screen:1 (-1, 1319), never spilling to x=0 primary screen
      await driver.injectInput("screen:1", { type: "pointer", action: "click", nx: 1.0, ny: 1.0 });
      const edgeClick = calls.filter((c) => c.args[0] === "click").at(-1);
      assert.equal(edgeClick?.args[1], "-1");
      assert.equal(edgeClick?.args[2], "1319");

      // Dynamic resolution change on screen:1 immediately updates pointer mapping on next frame
      currentBounds = { x: 1728, y: 0, width: 2560, height: 1440 };
      await driver.captureWindow("screen:1", { maxWidth: 1600, quality: 72, sinceNativeSeq: "11" });
      await driver.injectInput("screen:1", { type: "pointer", action: "click", nx: 0.5, ny: 0.5 });
      const resizedClick = calls.filter((c) => c.args[0] === "click").at(-1);
      // 1728 + 1280 = 3008; 0 + 720 = 720
      assert.equal(resizedClick?.args[1], "3008");
      assert.equal(resizedClick?.args[2], "720");
    } finally {
      driver.dispose();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("4. PortalTargetBoundsTracker merges fresh bounds while preserving window metadata, and native helpers emit live bounds & sync warp", () => {
    const tracker = new PortalTargetBoundsTracker();
    tracker.record("42", { x: 120, y: 80, width: 1440, height: 900 }, 10_000);
    const merged = tracker.mergeIntoTarget(
      "42",
      { id: "42", appName: "Chrome", title: "Demo", pid: 777, bounds: { x: 0, y: 0, width: 800, height: 600 } },
      11_000,
    );
    assert.equal(merged?.pid, 777);
    assert.deepEqual(merged?.bounds, { x: 120, y: 80, width: 1440, height: 900 });

    // Windows C# helper emits live |bounds:x,y,w,h| for multi-monitor non-zero origins
    assert.match(WIN_CS_SRC, /dims:\{0\}x\{1\}\|bounds:\{2\},\{3\},\{4\},\{5\}\|cursor:/);
    // macOS Swift helper warps hardware cursor before down/click events so visual OS cursor stays 1:1 locked
    assert.match(MAC_SWIFT_SRC, /if action == "down" \{[\s\S]{0,220}CGWarpMouseCursorPosition\(pt\)/);
  });
});
