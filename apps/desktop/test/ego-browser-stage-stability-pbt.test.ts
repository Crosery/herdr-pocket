import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  computePortalFrameRect,
  resolvePortalFrameLayoutDims,
} from "../src/lib/portalStageCoords.ts";
import {
  mergeLocalPortalCaptureOptions,
  parseLocalPortalCaptureMeta,
} from "../src/lib/portalClient.ts";

const DESKTOP_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const readDesktop = (rel: string) => readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");

describe("Bug #10 regression (desktop): EGO/AI browser stage geometry & concurrent local capture stability", () => {
  test("parseLocalPortalCaptureMeta extracts canonical logical bounds alongside downscaled pixel dims", () => {
    const parsed960 = parseLocalPortalCaptureMeta(
      "dims:960x640\nbounds:120,80,1200,800\ncursor:0.5,0.25,1\nseq:42\n",
      { width: 1200, height: 800 },
    );
    assert.equal(parsed960.width, 960);
    assert.equal(parsed960.height, 640);
    assert.equal(parsed960.logicalWidth, 1200);
    assert.equal(parsed960.logicalHeight, 800);
    assert.equal(parsed960.seq, "42");
    assert.deepEqual(parsed960.cursor, { x: 0.5, y: 0.25, visible: true });

    const parsed1600 = parseLocalPortalCaptureMeta(
      "dims:1600x1066\nbounds:120,80,1200,800\nseq:43\n",
      { width: 1200, height: 800 },
    );
    assert.equal(parsed1600.width, 1600);
    assert.equal(parsed1600.height, 1066);
    assert.equal(parsed1600.logicalWidth, 1200);
    assert.equal(parsed1600.logicalHeight, 800);

    // Fallback when bounds header is omitted
    const parsedNoBounds = parseLocalPortalCaptureMeta("dims:800x600\n", { width: 1200, height: 800 });
    assert.equal(parsedNoBounds.width, 800);
    assert.equal(parsedNoBounds.height, 600);
    assert.equal(parsedNoBounds.logicalWidth, undefined);
    assert.equal(parsedNoBounds.logicalHeight, undefined);

    // resolvePortalFrameLayoutDims strictly prefers canonical logical bounds over downscaled/distorted pixels
    assert.deepEqual(
      resolvePortalFrameLayoutDims(
        { width: 480, height: 360, logicalWidth: 1200, logicalHeight: 800 },
        { width: 640, height: 480 },
      ),
      { width: 1200, height: 800 },
    );
    assert.deepEqual(
      resolvePortalFrameLayoutDims(
        { width: 800, height: 500, logicalWidth: 0, logicalHeight: Number.NaN },
        { width: 640, height: 480 },
      ),
      { width: 800, height: 500 },
    );
    assert.deepEqual(
      resolvePortalFrameLayoutDims(null, { width: 640, height: 480 }),
      { width: 640, height: 480 },
    );
  });

  test("mergeLocalPortalCaptureOptions coalesces concurrent PiP + Tab + Modal subscribers to max resolution/fps/quality without thrashing", () => {
    const pip = { fps: 30, maxWidth: 960, quality: 58, showCursor: true };
    const tab = { fps: 30, maxWidth: 1440, quality: 68, showCursor: true };
    const modal = { fps: 60, maxWidth: 1600, quality: 72, showCursor: true };

    assert.deepEqual(mergeLocalPortalCaptureOptions([pip, tab, modal]), {
      fps: 60,
      maxWidth: 1600,
      quality: 72,
      showCursor: true,
    });
    assert.deepEqual(mergeLocalPortalCaptureOptions([pip, tab]), {
      fps: 30,
      maxWidth: 1440,
      quality: 68,
      showCursor: true,
    });
    assert.deepEqual(mergeLocalPortalCaptureOptions([pip]), pip);
  });

  test("PBT (300 runs): rendered stage frame rect is invariant across maxWidth/ABR/DPR resolution changes and monotonic across small-window, expanded, and maximized viewports", () => {
    const gen = makeGen((rng) => {
      const logicalW = rng.int(480, 1920);
      const logicalH = rng.int(360, 1200);
      const stageW = rng.pick([328, 352, 640, 960, 1280, 1440, 1920]);
      const stageH = rng.pick([224, 248, 420, 640, 800, 900, 1080]);
      const maxWidths = [720, 960, 1280, 1440, 1600, 2240];
      return {
        value: { logicalW, logicalH, stageW, stageH, maxWidths },
        children: () => [],
      };
    });

    assertProperty(
      gen,
      ({ logicalW, logicalH, stageW, stageH, maxWidths }) => {
        let baselineRect: ReturnType<typeof computePortalFrameRect> | null = null;
        for (const maxDim of maxWidths) {
          const longest = Math.max(logicalW, logicalH);
          const scale = Math.min(2, maxDim / longest);
          const pixelW = Math.max(2, Math.round(logicalW * scale) & ~1);
          const pixelH = Math.max(2, Math.round(logicalH * scale) & ~1);
          const layoutDims = resolvePortalFrameLayoutDims(
            {
              width: pixelW,
              height: pixelH,
              logicalWidth: logicalW,
              logicalHeight: logicalH,
              displayScale: pixelW / logicalW,
            },
            { width: logicalW, height: logicalH },
          );
          assert.equal(layoutDims.width, logicalW);
          assert.equal(layoutDims.height, logicalH);
          const rect = computePortalFrameRect({
            stageWidth: stageW,
            stageHeight: stageH,
            contentWidth: layoutDims.width,
            contentHeight: layoutDims.height,
            zoom: 1,
            panX: 0,
            panY: 0,
          });

          // Zero clipping inside stage bounds
          assert.ok(rect.left >= -0.001 && rect.top >= -0.001);
          assert.ok(rect.left + rect.width <= stageW + 0.001);
          assert.ok(rect.top + rect.height <= stageH + 0.001);

          if (!baselineRect) {
            baselineRect = rect;
          } else {
            // Must NOT grow or shrink by > 0.5px when only stream maxWidth/ABR changes!
            assert.ok(
              Math.abs(rect.width - baselineRect.width) <= 0.5,
              `stage frame width jumped from ${baselineRect.width} to ${rect.width} at maxDim=${maxDim}`,
            );
            assert.ok(
              Math.abs(rect.height - baselineRect.height) <= 0.5,
              `stage frame height jumped from ${baselineRect.height} to ${rect.height} at maxDim=${maxDim}`,
            );
          }
        }

        // Monotonicity: enlarging the stage in both axes must never shrink the rendered frame
        const smallRect = computePortalFrameRect({
          stageWidth: 328,
          stageHeight: 224,
          contentWidth: logicalW,
          contentHeight: logicalH,
        });
        const expandedRect = computePortalFrameRect({
          stageWidth: 1120,
          stageHeight: 720,
          contentWidth: logicalW,
          contentHeight: logicalH,
        });
        const maximizedRect = computePortalFrameRect({
          stageWidth: 1920,
          stageHeight: 1080,
          contentWidth: logicalW,
          contentHeight: logicalH,
        });
        assert.ok(expandedRect.width >= smallRect.width && expandedRect.height >= smallRect.height);
        assert.ok(maximizedRect.width >= expandedRect.width && maximizedRect.height >= expandedRect.height);
      },
      { name: "desktop-portal-stage-stability-and-monotonicity", runs: 300 },
    );
  });

  test("portalClient coalesces concurrent local macOS capture subscriptions and AiBrowserTabPane fences background/preset viewport syncs", () => {
    const portalClientSrc = readDesktop("src/lib/portalClient.ts");
    const aibTabSrc = readDesktop("src/components/AiBrowserTabPane.tsx");
    const stageSrc = readDesktop("src/components/PortalRemoteStage.tsx");
    const pipSrc = readDesktop("src/components/SessionPortalPiP.tsx");

    // 1. portalClient must coalesce concurrent local macOS streams per host+portal with monotonic sequence
    assert.match(portalClientSrc, /localPortalCaptureGroups/);
    assert.match(portalClientSrc, /mergeLocalPortalCaptureOptions/);
    assert.match(portalClientSrc, /parseLocalPortalCaptureMeta/);

    // 2. PortalRemoteStage & SessionPortalPiP must use resolvePortalFrameLayoutDims so canonical logical dimensions govern contain rect
    assert.match(stageSrc, /resolvePortalFrameLayoutDims/);
    assert.match(pipSrc, /resolvePortalFrameLayoutDims/);

    // 3. AiBrowserTabPane must not push competing viewport resizes when inactive or when a fixed viewport preset is active
    assert.match(aibTabSrc, /if\s*\(\s*!activeRef\.current\s*\|\|\s*activeViewportPresetRef\.current\s*\)\s*return;/);
    assert.match(aibTabSrc, /if\s*\(\s*!active\s*\|\|\s*!hasLiveSession\s*\|\|\s*!lastViewportRef\.current\s*\|\|\s*activePreset\s*\)\s*return;/);
  });
});
