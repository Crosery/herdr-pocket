import assert from "node:assert/strict";
import test from "node:test";
import type { TerminalRowsEvent } from "@herdr-pocket/protocol";
import {
  DEFAULT_CELL_RATIO,
  DEFAULT_CJK_RATIO,
  TERM_SEQ_GAP_BACKOFF_MS,
  TERM_SLOW_FALLBACK_MS,
  computeRemainingSlowMs,
  mergeCjkCellMetric,
  mergeMonoCellMetric,
  nextSeqGapRetryDelayMs,
} from "../src/lib/termRetry.ts";
import { installTermRetryProtocolHook } from "./_termRetryLoader.mjs";

installTermRetryProtocolHook();
const { TermScreen } = (await import("../src/lib/termscreen.ts")) as typeof import("../src/lib/termscreen.ts");

test("useCellMetrics merge helpers default CJK fallback ratio to 1 (never 20)", () => {
  assert.equal(DEFAULT_CJK_RATIO, 1);
  assert.equal(DEFAULT_CELL_RATIO, 0.6);

  // Mono probe fires BEFORE CJK probe: cjk must fall back to 1 (not 20!).
  const afterMono = mergeMonoCellMetric(null, 120);
  assert.equal(afterMono.cell, 0.6);
  assert.equal(afterMono.cjk, 1);

  const fontSize = 12;
  const cellW = fontSize * afterMono.cell;
  const wideGap = 2 * cellW - fontSize * afterMono.cjk;
  assert.ok(
    Math.abs(wideGap) < fontSize,
    `wideGap with fallback CJK ratio must stay bounded (got ${wideGap} for fontSize=${fontSize})`,
  );

  // Undefined measured widths fall back cleanly to 120px mono / 200px CJK.
  assert.deepEqual(mergeMonoCellMetric(null, undefined), { cell: 0.6, cjk: 1 });
  assert.deepEqual(mergeCjkCellMetric(null, undefined), { cell: 0.6, cjk: 1 });

  // CJK probe fires BEFORE mono probe, then mono fires later and preserves measured CJK ratio.
  const afterCjk = mergeCjkCellMetric(null, 210);
  assert.equal(afterCjk.cell, 0.6);
  assert.equal(afterCjk.cjk, 1.05);

  const afterBoth = mergeMonoCellMetric(afterCjk, 124);
  assert.equal(afterBoth.cell, 0.62);
  assert.equal(afterBoth.cjk, 1.05);
});

test("sequence-gap retry backoff is bounded (80 -> 160 -> 250ms) and never starves slow fallback polling", () => {
  assert.deepEqual([...TERM_SEQ_GAP_BACKOFF_MS], [80, 160, 250]);
  assert.deepEqual(
    [-2, 0, 1, 2, 3, 5, 100].map((n) => nextSeqGapRetryDelayMs(n)),
    [80, 80, 160, 250, 250, 250, 250],
  );

  // Simulate repeated automatic sequence-gap retries while live streaming never latches.
  const startedAt = 10_000;
  let now = startedAt;
  let engagedAt: number | null = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    const remaining = computeRemainingSlowMs(startedAt, now, TERM_SLOW_FALLBACK_MS);
    if (remaining === 0) {
      engagedAt = now;
      break;
    }
    const delay = nextSeqGapRetryDelayMs(attempt);
    if (now + delay >= startedAt + TERM_SLOW_FALLBACK_MS) {
      engagedAt = startedAt + TERM_SLOW_FALLBACK_MS;
      break;
    }
    now += delay;
  }

  assert.equal(
    engagedAt,
    startedAt + TERM_SLOW_FALLBACK_MS,
    "slow fallback timer must engage at exactly 1500ms instead of being starved across retries",
  );
  assert.equal(computeRemainingSlowMs(startedAt, startedAt + 2000), 0);
  assert.equal(computeRemainingSlowMs(startedAt, startedAt - 500), TERM_SLOW_FALLBACK_MS);
});

test("TermScreen applies forwarded cursor metadata from TerminalRowsEvent and rejects out-of-order deltas cleanly", () => {
  const ts = new TermScreen();

  // Out-of-order seq=2 arriving before seq=1 must return false so caller triggers bounded resync.
  const outOfOrder: TerminalRowsEvent = {
    kind: "terminal_rows",
    seq: 2,
    cols: 120,
    rows: 40,
    set: [[0, "delta-before-snapshot"]],
    at: 1,
  };
  assert.equal(ts.rows(outOfOrder), false);

  // Full snapshot seq=1 with explicit cursor succeeds and preserves cursor coordinates + visibility.
  const snap: TerminalRowsEvent = {
    kind: "terminal_rows",
    seq: 1,
    cols: 120,
    rows: 40,
    lines: ["$ echo ok", "ok", "$ "],
    cursor: { x: 2, y: 2, visible: true },
    at: 2,
  };
  assert.equal(ts.rows(snap), true);
  const v1 = ts.view();
  assert.deepEqual(v1.cursor, { row: 2, col: 2, visible: true });

  // Follow-up delta seq=2 updates cursor position and visibility.
  const delta: TerminalRowsEvent = {
    kind: "terminal_rows",
    seq: 2,
    cols: 120,
    rows: 40,
    set: [[2, "$ ls"]],
    cursor: { x: 4, y: 2, visible: false },
    at: 3,
  };
  assert.equal(ts.rows(delta), true);
  const v2 = ts.view();
  assert.deepEqual(v2.cursor, { row: 2, col: 4, visible: false });
});
