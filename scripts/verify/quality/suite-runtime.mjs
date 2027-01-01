/** S6 consumes the actual Chrome matrix, not just its self-reported averages. */
import { TIMING_STEPS, MEMORY_STEPS } from "../scorecard/desktopSweep.mjs";
import { UX_THEMES, UX_VIEWPORTS, percentile } from "../scorecard/chromeHarness.mjs";
import { round2 } from "../scorecard/rubric.mjs";

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const positive = (n) => Number.isFinite(n) && n > 0;
const nonNegative = (n) => Number.isFinite(n) && n >= 0;
const matrixSize = UX_VIEWPORTS.length * UX_THEMES.length;
const overflowTolerancePx = 1; // Same layout rounding tolerance as chromeProbe.mjs.

function validateMatrix(ux, cells) {
  if (cells.length !== matrixSize) return false;
  for (const { label, width, height } of UX_VIEWPORTS) {
    for (const theme of UX_THEMES) {
      const cell = cells.find((c) => c?.viewportLabel === label && c.theme === theme);
      if (!cell || !count(cell.totalControls) || !cell.totalControls ||
          !count(cell.workControls) || !cell.workControls || !count(cell.assistantControls) || !cell.assistantControls ||
          cell.workControls + cell.assistantControls !== cell.totalControls ||
          cell.viewport !== `${width}x${height}` || cell.assistantViewport !== cell.viewport || cell.assistantTheme !== theme ||
          !count(cell.clippedCount) || cell.clippedCount > cell.totalControls ||
          !count(cell.occludedCount) || cell.occludedCount > cell.totalControls ||
          !count(cell.errorCount) || !nonNegative(cell.horizontalOverflowPx) ||
          cell.clippedSample?.length > cell.clippedCount || cell.occludedSample?.length > cell.occludedCount ||
          cell.errors?.length > cell.errorCount) return false;
    }
  }
  const sum = (key) => cells.reduce((s, c) => s + c[key], 0);
  const total = sum("totalControls");
  const pct = (failures) => round2(((total - failures) / total) * 100);
  return ux.totalControls === total &&
    ux.clippedCount === sum("clippedCount") && ux.zeroClipRatePct === pct(ux.clippedCount) &&
    ux.occludedCount === sum("occludedCount") && ux.zeroOcclusionRatePct === pct(ux.occludedCount) &&
    ux.runtimeErrorCount === sum("errorCount") &&
    ux.overflowCellFails === cells.filter((c) => c.horizontalOverflowPx > overflowTolerancePx).length;
}

function validateMemory({ before, after, heapDeltaMB, nodesDelta, listenersDelta }) {
  const valid = (sample) => positive(sample?.jsHeapUsedMB) && count(sample.domNodes) && sample.domNodes > 0 &&
    count(sample.jsEventListeners);
  return valid(before) && valid(after) &&
    heapDeltaMB === round2(Math.max(0, after.jsHeapUsedMB - before.jsHeapUsedMB)) &&
    nodesDelta === Math.max(0, after.domNodes - before.domNodes) &&
    listenersDelta === Math.max(0, after.jsEventListeners - before.jsEventListeners);
}

/** One assertion per expected coordinate and metric, even for missing cells. */
export function inspectRuntime({ chromeResult, hostdRuntime: host, bundleAssets: bundle }) {
  const ux = chromeResult.uxMatrix ?? {};
  const perf = chromeResult.performance ?? {};
  const mem = chromeResult.memory ?? {};
  const cells = Array.isArray(ux.cells) ? ux.cells : [];
  const trace = perf.traceSummary;
  const matrixValid = validateMatrix(ux, cells);
  const steps = perf.transitions;
  const timingComplete = !perf.failedStep && Array.isArray(steps) && steps.length === TIMING_STEPS.length &&
    TIMING_STEPS.every((label, i) => steps[i]?.label === label && positive(steps[i].ms)) &&
    percentile(steps.map(s => s.ms), 95) === perf.interactionP95Ms;
  const performanceValid = timingComplete && positive(perf.loadReadyMs) && positive(perf.interactionP95Ms) && positive(perf.fps) &&
    trace?.complete === true && count(trace.totalEvents) && trace.totalEvents > 0 && count(trace.longTaskCount) &&
    trace.longTaskCount <= trace.totalEvents && nonNegative(trace.tbtMs);
  const memoryValid = validateMemory(mem) && !mem.failedStep && Array.isArray(mem.visitedSurfaces) &&
    mem.visitedSurfaces.length === MEMORY_STEPS.length && MEMORY_STEPS.every((label, i) => mem.visitedSurfaces[i] === label);
  const hostValid = host?.available === true && positive(host.rssMB) &&
    nonNegative(host.idleLagP99Ms) && nonNegative(host.loadLagP99Ms);
  const bundleValid = bundle?.available === true && positive(bundle.initialTotalGzipKB) &&
    nonNegative(bundle.lazyChunkRatioPct) && bundle.lazyChunkRatioPct <= 100;

  const cases = [];
  const add = (name, ok, detail) => cases.push({ name, status: ok ? "passed" : "failed", detail });
  for (const { label } of UX_VIEWPORTS) {
    for (const theme of UX_THEMES) {
      const key = `${label}/${theme}`;
      const cell = cells.find((c) => c?.viewportLabel === label && c.theme === theme);
      const check = (metric, pass, desc) => add(`s6-ux-${metric}-${key}`, matrixValid && pass,
        matrixValid ? `${key} ${desc}` : `${key} 证据缺失、重复或与汇总不符`);
      check("clip", cell?.clippedCount === 0, `裁切 ${cell?.clippedCount}/${cell?.totalControls}`);
      check("occlusion", cell?.occludedCount === 0, `遮挡 ${cell?.occludedCount}/${cell?.totalControls}`);
      check("overflow", cell?.horizontalOverflowPx <= overflowTolerancePx, `水平溢流 ${cell?.horizontalOverflowPx}px`);
      check("errors", cell?.errorCount === 0, `运行时报错 ${cell?.errorCount}`);
    }
  }
  add("s6-chrome-trace-captured", performanceValid, "Chrome Trace / 加载 / 交互 / 帧率采样");
  add("s6-memory-gc-sampled", memoryValid, "GC 前后堆、DOM 与监听器采样");
  add("s6-hostd-runtime-sampled", hostValid, "hostd RSS 与空载、负载 P99 采样");
  add("s6-bundle-gzip-sampled", bundleValid, "首屏 gzip 与懒加载占比采样");
  const incomplete = !(matrixValid && performanceValid && memoryValid && hostValid && bundleValid);
  return { ux, perf, mem, cells, cases, incomplete };
}
