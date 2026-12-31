/**
 * Real Headless Chromium CDP benchmark orchestrator for D1, D2, D3, and D4 runtime tokens:
 *   - D1: Chrome Tracing (`Tracing.start`), FCP/loadReady, view-switch P95,
 *         Long Tasks (>50ms), TBT, FPS, and Top 5 slow trace event attribution.
 *   - D2: Multi-view sweep + GC net memory delta (`JSHeapUsedSize`, `Nodes`, `JSEventListeners`).
 *   - D3: Wide (`1440x900`) + Narrow (`960x720`) x Light + Dark matrix audit for
 *         zero clipping, `elementFromPoint` zero occlusion, zero overflow, zero errors.
 *   - D4 (runtime): Computed Light & Dark CSS design token verification.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { REPO_ROOT } from "../lib.mjs";
import {
  LOOPBACK,
  REQUIRED_THEME_TOKENS,
  UX_THEMES,
  UX_VIEWPORTS,
  analyzeChromeTraceEvents,
  clickVisibleSelector,
  demoBootstrapScript,
  detectDemoServerUrl,
  evalValue,
  percentile,
  pressEscape,
  readPerformanceCounters,
  resolveChromeBinary,
  sanitizeTraceUrl,
  serveDistStatic,
  settleFrames,
  waitUntil,
  withIsolatedChrome,
} from "./chromeHarness.mjs";
import { round2 } from "./rubric.mjs";

export { REQUIRED_THEME_TOKENS, UX_THEMES, UX_VIEWPORTS, analyzeChromeTraceEvents, resolveChromeBinary };

const TRACE_MAX_BUFFERED_EVENTS = 160_000; // Cap in-memory trace buffer against extreme traces.
const FPS_SAMPLE_DURATION_MS = 360; // ~21 frames at 60Hz for steady main-thread cadence sampling.
const DROPPED_FRAME_THRESHOLD_MS = 22; // >22ms inter-frame delta indicates missed 60Hz vsync frame.
const BOUND_TOLERANCE_PX = 0.5; // Subpixel layout rounding margin.

function browserSurfaceGeometryAudit(requiredTokens, boundTolerancePx) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const isVisible = (el) => {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 4 && r.height >= 4 && el.getClientRects().length > 0;
  };
  const controlSelector = 'button, a[href], [role="button"], [role="tab"], [role="switch"]';
  const candidates = Array.from(document.querySelectorAll(controlSelector)).filter((el) => {
    if (!isVisible(el)) return false;
    const parentCtrl = el.parentElement?.closest(controlSelector);
    if (parentCtrl && isVisible(parentCtrl)) return false;
    const r = el.getBoundingClientRect();
    if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) return false;
    return true;
  });

  const clippedControls = [];
  const occludedControls = [];

  for (const el of candidates) {
    const r = el.getBoundingClientRect();
    const label = (
      el.dataset.testid ||
      el.getAttribute("aria-label") ||
      el.getAttribute("title") ||
      el.textContent?.trim() ||
      el.className ||
      el.tagName
    ).slice(0, 64);

    let clipped =
      r.left < -boundTolerancePx ||
      r.right > vw + boundTolerancePx ||
      r.top < -boundTolerancePx ||
      r.bottom > vh + boundTolerancePx;

    if (!clipped) {
      for (let p = el.parentElement; p; p = p.parentElement) {
        const cs = getComputedStyle(p);
        const pr = p.getBoundingClientRect();
        if (cs.overflowX === "hidden" || cs.overflowX === "clip") {
          if (r.left < pr.left - boundTolerancePx || r.right > pr.right + boundTolerancePx) {
            clipped = true;
            break;
          }
        }
        if (cs.overflowY === "hidden" || cs.overflowY === "clip") {
          if (r.top < pr.top - boundTolerancePx || r.bottom > pr.bottom + boundTolerancePx) {
            clipped = true;
            break;
          }
        }
      }
    }
    if (clipped) {
      clippedControls.push({ label, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) });
    }

    const cx = Math.min(vw - 1, Math.max(1, (r.left + r.right) / 2));
    const cy = Math.min(vh - 1, Math.max(1, (r.top + r.bottom) / 2));
    const hitEl = document.elementFromPoint(cx, cy);
    const hitOk = Boolean(hitEl && (el.contains(hitEl) || hitEl === el));
    if (!hitOk) {
      occludedControls.push({
        label,
        coveredBy: (hitEl?.dataset?.testid || hitEl?.className || hitEl?.tagName || "unknown").toString().slice(0, 64),
      });
    }
  }

  const rootStyle = getComputedStyle(document.documentElement);
  const tokens = {};
  for (const name of requiredTokens) {
    tokens[name] = rootStyle.getPropertyValue(name).trim();
  }

  return {
    width: vw,
    height: vh,
    theme: document.documentElement.dataset.theme || "",
    horizontalOverflowPx: Math.max(0, Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth)),
    totalControls: candidates.length,
    clippedCount: clippedControls.length,
    occludedCount: occludedControls.length,
    clippedSample: clippedControls.slice(0, 5),
    occludedSample: occludedControls.slice(0, 5),
    tokens,
  };
}

/**
 * Executes the combined real Headless Chromium benchmark suite for D1, D2, D3, and D4 runtime tokens.
 */
export async function runDesktopChromeProbe(options = {}) {
  const distDir = resolve(options.distDir ?? join(REPO_ROOT, "apps", "desktop", "dist"));
  const traceDir = resolve(options.traceDir ?? join(REPO_ROOT, "dist", "scorecard"));
  const versionTag = String(options.version ?? "snapshot").replace(/[^A-Za-z0-9._-]/g, "_");
  const chromePath = resolveChromeBinary(options.chromePath);

  if (!chromePath) {
    return { available: false, reason: "Chrome/Chromium binary not found; set --chrome <path> or CHROME_PATH." };
  }
  if (!existsSync(join(distDir, "index.html"))) {
    return { available: false, reason: `Compiled desktop bundle missing at ${distDir}; build first with pnpm --dir apps/desktop build.` };
  }

  const demoServer = detectDemoServerUrl(distDir);
  const staticServer = await serveDistStatic(distDir);
  const port = staticServer.address().port;
  const appUrl = `http://${LOOPBACK}:${port}/`;

  try {
    return await withIsolatedChrome(chromePath, async ({ send, onEvent }) => {
      await send("Page.enable");
      await send("Runtime.enable");
      await send("Performance.enable");
      await send("HeapProfiler.enable");
      await send("Network.enable");

      // Phase 1: D1 Performance + Chrome Trace Capture (1440x900 Light)
      const traceEvents = [];
      let resolveTraceDone;
      const traceDone = new Promise((ok) => {
        resolveTraceDone = ok;
      });
      const unsubTrace = onEvent((method, params) => {
        if (method === "Tracing.dataCollected" && Array.isArray(params?.value)) {
          if (traceEvents.length < TRACE_MAX_BUFFERED_EVENTS) {
            traceEvents.push(...params.value.slice(0, TRACE_MAX_BUFFERED_EVENTS - traceEvents.length));
          }
        } else if (method === "Tracing.tracingComplete") {
          resolveTraceDone();
        }
      });

      await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      const boot1 = await send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${demoBootstrapScript})(${JSON.stringify(demoServer)}, "light")`,
      });

      await send("Tracing.start", {
        categories: "devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing,v8.execute",
        transferMode: "ReportEvents",
      });

      const navStart = performance.now();
      await send("Page.navigate", { url: appUrl });
      await waitUntil("desktop demo ready", () =>
        evalValue(
          send,
          `Boolean(document.querySelector('[data-testid="mode-switch-assistant"]')?.checkVisibility({ opacityProperty: true, visibilityProperty: true }))`,
        ),
      );
      await settleFrames(send);
      const loadReadyMs = round2(performance.now() - navStart);

      const paintTiming = await evalValue(
        send,
        `(() => {
          const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null;
          const nav = performance.getEntriesByType("navigation")[0];
          return { firstContentfulPaintMs: fcp, domInteractiveMs: nav ? nav.domInteractive : null };
        })()`,
      );

      const transitionSamples = [];
      const measureSwitch = async (label, selector, waitExpr) => {
        const t0 = performance.now();
        if (!(await clickVisibleSelector(send, selector))) return;
        if (waitExpr) await waitUntil(label, () => evalValue(send, waitExpr), 8_000).catch(() => {});
        await settleFrames(send);
        transitionSamples.push({ label, ms: round2(performance.now() - t0) });
      };

      await measureSwitch("work->assistant", '[data-testid="mode-switch-assistant"]', `Boolean(document.querySelector('[data-testid="pure-assistant-stage"]'))`);
      await measureSwitch("assistant->abilities", '[data-testid="assistant-abilities-btn"]', `Boolean(document.querySelector('[data-testid="assistant-abilities-space"]'))`);
      await measureSwitch("assistant->chat", '[data-testid="assistant-chat-btn"]', null);
      await measureSwitch("open-settings", '[data-tour="sidebar-settings"]', `Boolean(document.querySelector('.settings-frame,.pk-modal'))`);
      await pressEscape(send);
      await settleFrames(send);
      await measureSwitch("return->work", ".v3-sidebar .v3-agent", `!document.querySelector('[data-testid="pure-assistant-stage"]')?.checkVisibility({ opacityProperty: true, visibilityProperty: true })`);

      const fpsSample = await evalValue(
        send,
        `(async () => {
          const stamps = [];
          const endAt = performance.now() + ${FPS_SAMPLE_DURATION_MS};
          await new Promise((resolve) => {
            const step = (ts) => {
              stamps.push(ts);
              if (performance.now() < endAt) requestAnimationFrame(step);
              else resolve();
            };
            requestAnimationFrame(step);
          });
          if (stamps.length < 2) return { fps: 0, frames: stamps.length, droppedFrames: 0, droppedPct: 0 };
          let dropped = 0;
          for (let i = 1; i < stamps.length; i += 1) {
            if (stamps[i] - stamps[i - 1] > ${DROPPED_FRAME_THRESHOLD_MS}) dropped += 1;
          }
          const spanSec = Math.max(0.001, (stamps[stamps.length - 1] - stamps[0]) / 1000);
          return { fps: (stamps.length - 1) / spanSec, frames: stamps.length - 1, droppedFrames: dropped, droppedPct: (dropped / (stamps.length - 1)) * 100 };
        })()`,
      );

      await send("Tracing.end");
      await Promise.race([traceDone, delay(6_000, undefined, { ref: false })]);
      unsubTrace();
      await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: boot1.identifier });

      mkdirSync(traceDir, { recursive: true });
      const tracePath = join(traceDir, `desktop-trace-${versionTag}-${Date.now()}.json`);
      writeFileSync(tracePath, JSON.stringify({ traceEvents }), "utf8");
      const traceSummary = analyzeChromeTraceEvents(traceEvents);

      // Phase 2: D2 Multi-View Memory & Background Restraint Audit
      const boot2 = await send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${demoBootstrapScript})(${JSON.stringify(demoServer)}, "light")`,
      });
      await send("Page.navigate", { url: appUrl });
      await waitUntil("memory baseline ready", () =>
        evalValue(send, `Boolean(document.querySelector('[data-testid="mode-switch-assistant"]')?.checkVisibility({ opacityProperty: true, visibilityProperty: true }))`),
      );
      await settleFrames(send);
      await send("HeapProfiler.collectGarbage");
      await send("HeapProfiler.collectGarbage");
      const memBefore = await readPerformanceCounters(send);

      const visitedSurfaces = [];
      const tryVisit = async (name, selector) => {
        if (await clickVisibleSelector(send, selector)) {
          await settleFrames(send);
          visitedSurfaces.push(name);
        }
      };

      await tryVisit("workbench-agent", ".v3-sidebar .v3-agent");
      await tryVisit("assistant", '[data-testid="mode-switch-assistant"]');
      await tryVisit("assistant-profile", '[data-testid="assistant-profile-toggle"]');
      await tryVisit("assistant-abilities", '[data-testid="assistant-abilities-btn"]');
      await tryVisit("settings", '[data-tour="sidebar-settings"]');
      await pressEscape(send);
      await settleFrames(send);
      await tryVisit("tasks", '[data-testid="sidebar-tasks-entry"]');
      const memPeak = await readPerformanceCounters(send);

      await tryVisit("return-work", ".v3-sidebar .v3-agent");
      await settleFrames(send);
      await send("HeapProfiler.collectGarbage");
      await delay(80, undefined, { ref: false });
      await send("HeapProfiler.collectGarbage");
      const memAfter = await readPerformanceCounters(send);
      await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: boot2.identifier });

      const memoryAudit = {
        visitedSurfaces,
        before: memBefore,
        peak: memPeak,
        after: memAfter,
        signedHeapDeltaMB: round2(memAfter.jsHeapUsedMB - memBefore.jsHeapUsedMB),
        heapDeltaMB: round2(Math.max(0, memAfter.jsHeapUsedMB - memBefore.jsHeapUsedMB)),
        signedNodesDelta: memAfter.domNodes - memBefore.domNodes,
        nodesDelta: Math.max(0, memAfter.domNodes - memBefore.domNodes),
        signedListenersDelta: memAfter.jsEventListeners - memBefore.jsEventListeners,
        listenersDelta: Math.max(0, memAfter.jsEventListeners - memBefore.jsEventListeners),
      };

      // Phase 3: D3 UX Geometry Matrix (Wide/Narrow x Light/Dark) + D4 Runtime Theme Tokens
      const matrixCells = [];
      const runtimeTokensByTheme = {};

      for (const vp of UX_VIEWPORTS) {
        for (const theme of UX_THEMES) {
          const cellErrors = [];
          const unsubErr = onEvent((method, params) => {
            if (method === "Runtime.exceptionThrown") {
              cellErrors.push(`pageerror: ${params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? "unknown"}`);
            } else if (method === "Runtime.consoleAPICalled" && (params.type === "error" || params.type === "assert")) {
              cellErrors.push(`console.${params.type}: ${(params.args ?? []).map((a) => a.description ?? a.value).join(" ")}`);
            } else if (method === "Network.responseReceived" && params.response?.status >= 400) {
              cellErrors.push(`HTTP ${params.response.status} ${sanitizeTraceUrl(params.response.url)}`);
            }
          });

          await send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false });
          await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
          const bootCell = await send("Page.addScriptToEvaluateOnNewDocument", {
            source: `(${demoBootstrapScript})(${JSON.stringify(demoServer)}, ${JSON.stringify(theme)})`,
          });

          try {
            await send("Page.navigate", { url: appUrl });
            await waitUntil(`${vp.label}/${theme} desktop ready`, () =>
              evalValue(send, `Boolean(document.querySelector('[data-testid="mode-switch-assistant"]')?.checkVisibility({ opacityProperty: true, visibilityProperty: true }))`),
            );
            await settleFrames(send);

            const workAudit = await evalValue(
              send,
              `(${browserSurfaceGeometryAudit})(${JSON.stringify(REQUIRED_THEME_TOKENS)}, ${BOUND_TOLERANCE_PX})`,
            );
            if (!runtimeTokensByTheme[theme]) runtimeTokensByTheme[theme] = workAudit.tokens;

            let assistantAudit = null;
            if (await clickVisibleSelector(send, '[data-testid="mode-switch-assistant"]')) {
              await settleFrames(send);
              assistantAudit = await evalValue(
                send,
                `(${browserSurfaceGeometryAudit})(${JSON.stringify(REQUIRED_THEME_TOKENS)}, ${BOUND_TOLERANCE_PX})`,
              );
            }

            const totalControls = workAudit.totalControls + (assistantAudit?.totalControls ?? 0);
            const clippedCount = workAudit.clippedCount + (assistantAudit?.clippedCount ?? 0);
            const occludedCount = workAudit.occludedCount + (assistantAudit?.occludedCount ?? 0);
            matrixCells.push({
              viewport: `${vp.width}x${vp.height}`,
              viewportLabel: vp.label,
              theme,
              totalControls,
              clippedCount,
              occludedCount,
              horizontalOverflowPx: Math.max(workAudit.horizontalOverflowPx, assistantAudit?.horizontalOverflowPx ?? 0),
              errorCount: cellErrors.length,
              errors: cellErrors.slice(0, 5),
              clippedSample: [...workAudit.clippedSample, ...(assistantAudit?.clippedSample ?? [])].slice(0, 5),
              occludedSample: [...workAudit.occludedSample, ...(assistantAudit?.occludedSample ?? [])].slice(0, 5),
            });
          } finally {
            unsubErr();
            await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: bootCell.identifier });
          }
        }
      }

      const totalControlsAll = matrixCells.reduce((s, c) => s + c.totalControls, 0);
      const totalClippedAll = matrixCells.reduce((s, c) => s + c.clippedCount, 0);
      const totalOccludedAll = matrixCells.reduce((s, c) => s + c.occludedCount, 0);

      return {
        available: true,
        chromePath: "chromium-headless",
        performance: {
          firstContentfulPaintMs: round2(paintTiming.firstContentfulPaintMs),
          domInteractiveMs: round2(paintTiming.domInteractiveMs),
          loadReadyMs,
          interactionP95Ms: percentile(transitionSamples.map((s) => s.ms), 95),
          transitions: transitionSamples,
          fps: round2(fpsSample.fps),
          droppedFrames: fpsSample.droppedFrames,
          droppedFramePct: round2(fpsSample.droppedPct),
          tracePath,
          traceSummary,
        },
        memory: memoryAudit,
        uxMatrix: {
          cells: matrixCells,
          totalControls: totalControlsAll,
          clippedCount: totalClippedAll,
          occludedCount: totalOccludedAll,
          zeroClipRatePct: totalControlsAll > 0 ? round2(((totalControlsAll - totalClippedAll) / totalControlsAll) * 100) : 100,
          zeroOcclusionRatePct: totalControlsAll > 0 ? round2(((totalControlsAll - totalOccludedAll) / totalControlsAll) * 100) : 100,
          overflowCellFails: matrixCells.filter((c) => c.horizontalOverflowPx > 1).length,
          runtimeErrorCount: matrixCells.reduce((s, c) => s + c.errorCount, 0),
        },
        runtimeThemeTokens: runtimeTokensByTheme,
      };
    });
  } finally {
    staticServer.closeAllConnections?.();
    staticServer.close();
    staticServer.unref?.();
  }
}
