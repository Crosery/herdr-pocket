import assert from "node:assert/strict";
import test from "node:test";
import type { TerminalRowsEvent } from "@herdr-pocket/protocol";
import {
  DEFAULT_CJK_CELL_RATIO,
  DEFAULT_MONO_CELL_RATIO,
  TERMINAL_OOO_BACKOFF_MAX_MS,
  TerminalStreamRetryController,
  computeOutOfOrderRetryDelayMs,
  mergeCjkCellMetric,
  mergeMonoCellMetric,
} from "../src/lib/terminalStreamBackoff.ts";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpIssue131MobileResolveInstalled";
async function loadTermScreen() {
  const g = globalThis as Record<string, unknown>;
  if (!g[HOOK_KEY]) {
    g[HOOK_KEY] = true;
    const modSpec = "node:module";
    const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
    const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "@herdr-pocket/protocol") {
          return nextResolve(protoUrl, context);
        }
        if (specifier === "./ansi" && context.parentURL) {
          return nextResolve(new URL("./ansi.ts", context.parentURL).href, context);
        }
        return nextResolve(specifier, context);
      },
    });
  }
  const mod = (await import("../src/lib/termscreen.ts")) as typeof import("../src/lib/termscreen.ts");
  return mod.TermScreen;
}

const rowsEv = (ev: Partial<TerminalRowsEvent> & { seq: number }): TerminalRowsEvent => ({
  kind: "terminal_rows",
  cols: 80,
  rows: 24,
  at: 1,
  ...ev,
});

test("TermScreen.rows rejects stale/duplicate whole frames on an active stream while still accepting any initial seq after restart()", async () => {
  const TermScreen = await loadTermScreen();
  const scr = new TermScreen();

  assert.equal(scr.rows(rowsEv({ seq: 1, lines: ["line-1"], cols: 80, rows: 24 })), true);
  assert.equal(scr.rows(rowsEv({ seq: 2, set: [[0, "line-2"]] })), true);
  assert.equal(scr.rows(rowsEv({ seq: 3, set: [[0, "line-3"]] })), true);
  assert.equal(scr.plain(), "line-3");

  // Stale whole frame with seq <= current seq (3) must be rejected without rewinding seq or overwriting content.
  assert.equal(scr.rows(rowsEv({ seq: 1, lines: ["stale-whole-1"] })), false);
  assert.equal(scr.rows(rowsEv({ seq: 3, lines: ["dup-whole-3"] })), false);
  assert.equal(scr.plain(), "line-3");

  // Because seq was not rewound, next sequential delta seq=4 still applies cleanly.
  assert.equal(scr.rows(rowsEv({ seq: 4, set: [[0, "line-4"]] })), true);
  assert.equal(scr.plain(), "line-4");

  // A strictly newer whole frame (seq=5 > 4) still applies cleanly.
  assert.equal(scr.rows(rowsEv({ seq: 5, lines: ["newer-whole-5"] })), true);
  assert.equal(scr.plain(), "newer-whole-5");

  // After restart() (this.stream === null), any initial whole frame seq (e.g. seq: 10) is accepted.
  scr.restart();
  assert.equal(scr.rows(rowsEv({ seq: 10, lines: ["fresh-after-restart"] })), true);
  assert.equal(scr.plain(), "fresh-after-restart");
});

test("TerminalStreamRetryController uses bounded exponential backoff and never starves slow fallback across out-of-order resubscribe retries", async () => {
  const schedule = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => computeOutOfOrderRetryDelayMs(n));
  assert.deepEqual(schedule, [150, 300, 600, 1200, 2400, 4800, TERMINAL_OOO_BACKOFF_MAX_MS, TERMINAL_OOO_BACKOFF_MAX_MS]);

  const ctrl = new TerminalStreamRetryController();
  let slowFiredCount = 0;
  let slowState = false;
  const setSlow = (next: boolean) => {
    slowState = next;
  };

  // Arm slow timer with short deterministic test window (60ms).
  ctrl.armSlowIfNeeded(() => {
    slowFiredCount += 1;
    slowState = true;
  }, 60);

  // Simulate repeated out-of-order events + stream_open cycles every 15ms across >75ms.
  const delays: number[] = [];
  for (let i = 0; i < 5; i++) {
    ctrl.onStreamOpen();
    delays.push(ctrl.onOutOfOrder());
    // Re-running subscribe effect calls armSlowIfNeeded again; must NOT cancel or reset the pending slow timer.
    ctrl.armSlowIfNeeded(() => {
      slowFiredCount += 1;
      slowState = true;
    }, 60);
    await new Promise((r) => setTimeout(r, 18));
  }

  assert.deepEqual(delays, [150, 300, 600, 1200, 2400], "stream_open must NOT reset outOfOrderRetries");
  assert.equal(slowFiredCount, 1, "slow fallback timer must fire despite rapid out-of-order retries");
  assert.equal(slowState, true, "terminal.read polling fallback must remain active until a live frame arrives");

  // Applying a genuine live frame resets backoff and disarms slow fallback.
  ctrl.onLiveFrame(setSlow);
  assert.equal(ctrl.outOfOrderRetries, 0);
  assert.equal(slowState, false);
  assert.equal(ctrl.onOutOfOrder(), 150, "backoff restarts from 150ms only after a real live frame");

  // Cleanup reset cancels a pending timer cleanly.
  let firedAfterReset = false;
  ctrl.armSlowIfNeeded(() => {
    firedAfterReset = true;
  }, 30);
  ctrl.reset(setSlow);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(firedAfterReset, false);
});

test("mergeMonoCellMetric falls back to cjk=1 (never 20) so wideGap never collapses CJK rows before CJK layout finishes", () => {
  const afterMonoOnly = mergeMonoCellMetric(null, 120);
  assert.equal(afterMonoOnly.cell, DEFAULT_MONO_CELL_RATIO);
  assert.equal(afterMonoOnly.cjk, DEFAULT_CJK_CELL_RATIO);
  assert.notEqual(afterMonoOnly.cjk, 20);

  const fontSize = 12;
  const wideGap = 2 * (fontSize * afterMonoOnly.cell) - fontSize * afterMonoOnly.cjk;
  assert.ok(wideGap > 0 && wideGap < fontSize, `expected sane wideGap, got ${wideGap}`);

  const afterCjk = mergeCjkCellMetric(afterMonoOnly, 240);
  assert.equal(afterCjk.cell, DEFAULT_MONO_CELL_RATIO);
  assert.equal(afterCjk.cjk, 1.2);
});
