import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { shouldFilterTransientScreenshotScreencastFrame } from "../src/portal/cdpBrowser.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

describe("Hostd background browser space activeSpaceId preservation & transient screenshot screencast echo filter", () => {
  test("PBT (300 runs): shouldFilterTransientScreenshotScreencastFrame drops mismatched backing-surface echo frames during or right after ANY Page.captureScreenshot while accepting genuine viewport frames", () => {
    const genCase = makeGen((rng) => {
      const viewportW = rng.pick([520, 960, 1280, 1440]);
      const viewportH = rng.pick([680, 720, 820, 900]);
      const scale = rng.pick([0.5, 0.75, 1]);
      const backingScale = 2;
      const viewportDpr = scale * backingScale;
      const heightPerturb = rng.pick([0, 0, 1]);
      const deviceWidth = Math.round(viewportW * scale);
      const deviceHeight = Math.round(viewportH * scale) + heightPerturb;
      const screenshotActiveCount = rng.int(0, 2);
      const msSinceLastScreenshot = rng.pick([50, 400, 1100, 2500, 10_000]);
      const hasSharpenedJpeg = rng.bool();
      const lastCastMatchedViewport = rng.bool();
      const managedExternally = rng.bool();
      const isLoading = rng.bool();
      return {
        value: {
          viewportW,
          viewportH,
          scale,
          viewportDpr,
          backingScale,
          heightPerturb,
          deviceWidth,
          deviceHeight,
          screenshotActiveCount,
          msSinceLastScreenshot,
          hasSharpenedJpeg,
          lastCastMatchedViewport,
          managedExternally,
          isLoading,
        },
        children: () => [],
      };
    });

    assertProperty(
      genCase,
      (c) => {
        const drop = shouldFilterTransientScreenshotScreencastFrame({
          meta: { deviceWidth: c.deviceWidth, deviceHeight: c.deviceHeight },
          viewportW: c.viewportW,
          viewportH: c.viewportH,
          viewportDpr: c.viewportDpr,
          backingScale: c.backingScale,
          hasSharpenedJpeg: c.hasSharpenedJpeg,
          screenshotActiveCount: c.screenshotActiveCount,
          msSinceLastScreenshot: c.msSinceLastScreenshot,
          lastCastMatchedViewport: c.lastCastMatchedViewport,
          managedExternally: c.managedExternally,
          isLoading: c.isLoading,
        });

        const recentOrActiveScreenshot =
          c.hasSharpenedJpeg || c.screenshotActiveCount > 0 || c.msSinceLastScreenshot <= 1500;
        const exactBackingEcho =
          c.scale < 1 &&
          c.heightPerturb === 0 &&
          c.deviceWidth < c.viewportW &&
          c.deviceHeight < c.viewportH;

        if (!exactBackingEcho) {
          assert.equal(drop, false, "Frames matching true viewport or non-backing-surface geometry must NEVER be dropped");
        }
        if (c.managedExternally || c.isLoading || !c.lastCastMatchedViewport || !recentOrActiveScreenshot) {
          assert.equal(drop, false, "Must never drop resize/loading/external frames outside screenshot echo window");
        }
        if (
          !c.managedExternally &&
          !c.isLoading &&
          c.lastCastMatchedViewport &&
          recentOrActiveScreenshot &&
          exactBackingEcho
        ) {
          assert.equal(
            drop,
            true,
            "Exact scaled backing-surface echo frames during/after agent screenshot or thumbnail capture MUST be dropped",
          );
        }
      },
      { name: "filter-transient-screenshot-echo", runs: 300 },
    );
  });
});
