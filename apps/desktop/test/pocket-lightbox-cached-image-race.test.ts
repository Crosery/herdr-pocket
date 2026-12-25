import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createServer, type ViteDevServer } from "vite";
import {
  HeadlessCdpSession,
  findHeadlessChromeBinary,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");
const TEMP_CLEANUP_MAX_RETRIES = 4;
const TEMP_CLEANUP_RETRY_DELAY_MS = 50;
const RACE_HARNESS_VIEWPORT = { width: 1024, height: 720 } as const;
const CACHED_IMAGE_TRIAL_COUNT = 20;
const VIRTUAL_HARNESS_ID = "/__lightbox-race-entry.js";
const RESOLVED_HARNESS_ID = "\0__lightbox-race-entry.js";

const HARNESS_MODULE_SOURCE = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { PocketLightbox } from "/src/components/PocketLightbox.tsx";
import { ToastProvider } from "/src/components/PocketUI.tsx";

// Two distinct valid 1x1 PNG data URLs (decoded synchronously from memory on mount/switch).
const PNG_A = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_B = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const ITEMS = [
  { id: "cached-a", name: "cached-a.png", imageSrc: PNG_A },
  { id: "cached-b", name: "cached-b.png", imageSrc: PNG_B },
];

function Harness() {
  const [open, setOpen] = useState(false);
  const [idx, setIdx] = useState(0);
  return React.createElement(
    ToastProvider,
    null,
    React.createElement("img", { id: "preload-a", src: PNG_A, width: 16, height: 16 }),
    React.createElement("img", { id: "preload-b", src: PNG_B, width: 16, height: 16 }),
    React.createElement("button", { id: "open-lb", onClick: () => { setIdx(0); setOpen(true); } }, "open"),
    open
      ? React.createElement(PocketLightbox, {
          items: ITEMS,
          index: idx,
          onIndexChange: setIdx,
          onClose: () => setOpen(false),
        })
      : null,
  );
}

createRoot(document.getElementById("root")).render(React.createElement(Harness));
window.__HARNESS_READY__ = true;
`;

/**
 * Regression test for Desktop & Harmony UI CI failure in `PocketLightbox`:
 * `apps/desktop/src/components/PocketLightbox.tsx` previously ran `useEffect(() => { setNatural(null); ... })`
 * asynchronously after paint on `[current?.id, imageSrc]`. For already-cached `blob:` / `data:` images
 * (whose `img.complete && img.naturalWidth > 0` is already true on mount or whose `load` event fires
 * before the passive effect flushes), `natural` was clobbered back to `null`, leaving the zoom-in /
 * rotate buttons `disabled` immediately after opening or switching items.
 */
test("PocketLightbox hydrates already-cached images synchronously and never leaves zoom/rotate disabled on mount or switch", async (t) => {
  const chromeBin = findHeadlessChromeBinary();
  if (!chromeBin) {
    t.skip("No Chrome/Chromium binary available on this runner");
    return;
  }

  const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-lightbox-race-vite-"));
  let vite: ViteDevServer | null = null;
  let browser: HeadlessCdpSession | null = null;

  try {
    const port = await reserveLoopbackPort();
    const harnessHtml = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>PocketLightbox Race Harness</title></head>
  <body>
    <div id="root"></div>
    <script type="module" src="${VIRTUAL_HARNESS_ID}"></script>
  </body>
</html>`;
    vite = await createServer({
      root: DESKTOP_ROOT,
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      cacheDir: viteCacheDir,
      logLevel: "silent",
      server: { host: "127.0.0.1", port, strictPort: true },
      plugins: [
        {
          name: "pocket-lightbox-race-harness",
          configureServer(server) {
            server.middlewares.use("/__lightbox-race-harness.html", async (req, res, next) => {
              try {
                const transformed = await server.transformIndexHtml(
                  req.originalUrl ?? "/__lightbox-race-harness.html",
                  harnessHtml,
                );
                res.statusCode = 200;
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(transformed);
              } catch (err) {
                next(err);
              }
            });
          },
          resolveId(id) {
            if (id === VIRTUAL_HARNESS_ID) return RESOLVED_HARNESS_ID;
            return null;
          },
          load(id) {
            if (id === RESOLVED_HARNESS_ID) return HARNESS_MODULE_SOURCE;
            return null;
          },
        },
      ],
    });
    await vite.listen();
    const baseUrl = `http://127.0.0.1:${port}`;

    browser = await HeadlessCdpSession.launch(chromeBin);
    await browser.setViewport(RACE_HARNESS_VIEWPORT.width, RACE_HARNESS_VIEWPORT.height);
    await browser.goto(`${baseUrl}/__lightbox-race-harness.html`);
    await browser.waitFor(
      `Boolean(window.__HARNESS_READY__ && document.getElementById("preload-a")?.complete && document.getElementById("preload-a")?.naturalWidth > 0 && document.getElementById("preload-b")?.complete && document.getElementById("preload-b")?.naturalWidth > 0)`,
    );

    const report = (await browser.evalJson(`(async () => {
      const waitFor = async (fn, ms = 6000) => {
        const start = performance.now();
        while (performance.now() - start < ms) {
          if (fn()) return true;
          await new Promise((r) => setTimeout(r, 4));
        }
        return false;
      };

      const TRIALS = ${CACHED_IMAGE_TRIAL_COUNT};
      let mountZoomDisabledCount = 0;
      let mountZoomChangedCount = 0;
      let mountRotateDisabledCount = 0;
      let switchZoomDisabledCount = 0;
      let switchZoomChangedCount = 0;

      for (let i = 0; i < TRIALS; i += 1) {
        document.getElementById("open-lb").click();
        // Wait ONLY for img.complete && img.naturalWidth > 0 (exact condition used by UI E2E tests),
        // then inspect the Zoom In and Rotate buttons synchronously before any extra delay!
        const opened = await waitFor(() => {
          const img = document.querySelector(".pk-lb .pk-lb-img");
          return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
        });
        if (!opened) throw new Error("Lightbox did not open on trial " + i);

        const zoomBtn = document.querySelector('.pk-lb button[aria-label="放大"]');
        const rotateBtn = document.querySelector('.pk-lb button[aria-label="顺时针旋转 90 度"]');
        if (zoomBtn.disabled) mountZoomDisabledCount += 1;
        if (rotateBtn.disabled) mountRotateDisabledCount += 1;
        const beforeMount = document.querySelector(".pk-lb .pk-lb-pct")?.textContent?.trim() || "";
        zoomBtn.click();
        const zoomChangedMount = await waitFor(() => (document.querySelector(".pk-lb .pk-lb-pct")?.textContent?.trim() || "") !== beforeMount, 1000);
        if (zoomChangedMount) mountZoomChangedCount += 1;

        // Switch to cached-b and immediately verify Zoom In is enabled and works without waiting.
        document.querySelector('.pk-lb button[aria-label="下一个"]').click();
        const switched = await waitFor(() => {
          const img = document.querySelector(".pk-lb .pk-lb-img");
          return img instanceof HTMLImageElement && img.alt === "cached-b.png" && img.complete && img.naturalWidth > 0;
        });
        if (!switched) throw new Error("Lightbox did not switch to cached-b on trial " + i);

        const zoomBtn2 = document.querySelector('.pk-lb button[aria-label="放大"]');
        if (zoomBtn2.disabled) switchZoomDisabledCount += 1;
        const beforeSwitch = document.querySelector(".pk-lb .pk-lb-pct")?.textContent?.trim() || "";
        zoomBtn2.click();
        const zoomChangedSwitch = await waitFor(() => (document.querySelector(".pk-lb .pk-lb-pct")?.textContent?.trim() || "") !== beforeSwitch, 1000);
        if (zoomChangedSwitch) switchZoomChangedCount += 1;

        document.querySelector(".pk-lb .pk-lb-close").click();
        await waitFor(() => !document.querySelector(".pk-lb"));
      }

      return {
        trials: TRIALS,
        mountZoomDisabledCount,
        mountRotateDisabledCount,
        mountZoomChangedCount,
        switchZoomDisabledCount,
        switchZoomChangedCount,
      };
    })()`)) as {
      trials: number;
      mountZoomDisabledCount: number;
      mountRotateDisabledCount: number;
      mountZoomChangedCount: number;
      switchZoomDisabledCount: number;
      switchZoomChangedCount: number;
    };

    assert.equal(report.mountZoomDisabledCount, 0, `Zoom button was disabled on mount in ${report.mountZoomDisabledCount}/${report.trials} cached-image trials`);
    assert.equal(report.mountRotateDisabledCount, 0, `Rotate button was disabled on mount in ${report.mountRotateDisabledCount}/${report.trials} cached-image trials`);
    assert.equal(report.mountZoomChangedCount, report.trials, `Zoom-in failed to change percentage on mount (${report.mountZoomChangedCount}/${report.trials})`);
    assert.equal(report.switchZoomDisabledCount, 0, `Zoom button was disabled on item switch in ${report.switchZoomDisabledCount}/${report.trials} cached-image trials`);
    assert.equal(report.switchZoomChangedCount, report.trials, `Zoom-in failed to change percentage on switch (${report.switchZoomChangedCount}/${report.trials})`);
    assert.deepEqual(browser.pageErrors, []);
    assert.deepEqual(browser.consoleErrors, []);
  } finally {
    await browser?.close();
    vite?.httpServer?.closeAllConnections?.();
    await vite?.close();
    if (fs.existsSync(viteCacheDir)) {
      fs.rmSync(viteCacheDir, {
        recursive: true,
        force: true,
        maxRetries: TEMP_CLEANUP_MAX_RETRIES,
        retryDelay: TEMP_CLEANUP_RETRY_DELAY_MS,
      });
    }
  }
});
