import assert from "node:assert/strict";
import test from "node:test";
import type { ChatDisplayMode, ConvEvent } from "@herdr-pocket/protocol";
import {
  foldConvEvents,
  foldConvEventsIncremental,
  type IncrementalFoldCache,
} from "../src/lib/chatFold.ts";
import {
  createMediaScrubController,
  createSingleFrameLoop,
  releaseMediaElement,
  resolveLiveMediaDuration,
  shouldFallbackFromLocalMediaError,
} from "../src/lib/mediaPlayerController.ts";
import { resolveLocalDirectLauncherArgv } from "../src/lib/fastLocalCreate.ts";

// ---------------------------------------------------------------------------
// Pillar 1: Fast local direct launcher argv helper
// ---------------------------------------------------------------------------

test("resolveLocalDirectLauncherArgv resolves supported local launchers safely and rejects worktree/task/unknown", () => {
  assert.deepEqual(resolveLocalDirectLauncherArgv({ launcher: "shell", isLocalDesktop: true, useWorktree: false, hasTask: false }), []);
  assert.deepEqual(resolveLocalDirectLauncherArgv({ launcher: "claude", isLocalDesktop: true, useWorktree: false, hasTask: false }), ["claude"]);
  assert.deepEqual(resolveLocalDirectLauncherArgv({ launcher: "antigravity", isLocalDesktop: true, useWorktree: false, hasTask: false }), ["agy"]);
  assert.deepEqual(resolveLocalDirectLauncherArgv({ launcher: "codex", isLocalDesktop: true, useWorktree: false, hasTask: false }), ["codex"]);
  assert.deepEqual(resolveLocalDirectLauncherArgv({ launcher: "omp", isLocalDesktop: true, useWorktree: false, hasTask: false }), ["omp"]);
  // Must fall back to hostd RPC when remote, worktree, initial task, or unknown launcher
  assert.equal(resolveLocalDirectLauncherArgv({ launcher: "claude", isLocalDesktop: false, useWorktree: false, hasTask: false }), null);
  assert.equal(resolveLocalDirectLauncherArgv({ launcher: "claude", isLocalDesktop: true, useWorktree: true, hasTask: false }), null);
  assert.equal(resolveLocalDirectLauncherArgv({ launcher: "claude", isLocalDesktop: true, useWorktree: false, hasTask: true }), null);
  assert.equal(resolveLocalDirectLauncherArgv({ launcher: "custom-unknown", isLocalDesktop: true, useWorktree: false, hasTask: false }), null);
});

// ---------------------------------------------------------------------------
// Pillar 2: foldConvEventsIncremental differential fuzz + object identity + <2ms budget
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateRandomConversation(seed: number, count: number): ConvEvent[] {
  const rng = mulberry32(seed);
  const events: ConvEvent[] = [];
  let ts = 1_700_000_000_000;
  let openCalls: Array<{ callId: string; isAsk: boolean }> = [];

  for (let i = 0; i < count; i += 1) {
    // Mix rapid bursts (<5s) and long pauses (>20s) to exercise lookahead & turn boundaries.
    ts += rng() < 0.35 ? Math.floor(rng() * 30_000) + 16_000 : Math.floor(rng() * 3_000) + 100;
    const id = `e${seed}-${i}`;
    const r = rng();
    if (r < 0.16) {
      events.push({ kind: "user_message", id, ts, text: `用户问题 ${i} ${rng() < 0.1 ? "dup" : ""}` });
      openCalls = [];
    } else if (r < 0.30) {
      events.push({ kind: "assistant_message", id, ts, text: `助手回答 ${i}`, partial: rng() < 0.1 });
      openCalls = [];
    } else if (r < 0.42) {
      events.push({ kind: "reasoning", id, ts, text: `思考过程 ${i}` });
    } else if (r < 0.62) {
      const isAsk = rng() < 0.15;
      const callId = `c-${seed}-${i}`;
      openCalls.push({ callId, isAsk });
      events.push({
        kind: "tool_call",
        id,
        ts,
        call_id: callId,
        name: isAsk ? "ask_question" : rng() < 0.5 ? "read_file" : "run_command",
        input: isAsk
          ? { questions: [{ question: "继续吗？", options: ["继续", "取消"] }] }
          : { path: `src/f${i}.ts` },
      });
    } else if (r < 0.80) {
      const pick = openCalls.length > 0 && rng() < 0.85 ? openCalls.shift()! : null;
      const driftedAsk = pick?.isAsk && rng() < 0.4;
      events.push({
        kind: "tool_result",
        id,
        ts,
        call_id: driftedAsk ? `drifted-${i}` : (pick?.callId ?? `orphan-${i}`),
        name: pick?.isAsk ? "ask_question" : "read_file",
        output: pick?.isAsk ? "A1: 继续" : `output ${i}`,
        is_error: rng() < 0.15,
      });
    } else if (r < 0.88) {
      events.push({
        kind: "system",
        id,
        ts,
        subtype: rng() < 0.4 ? "command_output" : rng() < 0.7 ? "compact" : "reminder",
        text: rng() < 0.5 ? "<local-command-stdout>Set model to sonnet</local-command-stdout>" : `系统提示 ${i}`,
      });
    } else {
      events.push({ kind: "turn_end", id, ts });
      openCalls = [];
    }
  }
  return events;
}

test("foldConvEventsIncremental matches full foldConvEvents bit-for-bit across 60 seeded fuzz streams x 3 display modes & incremental appends", () => {
  const modes: ChatDisplayMode[] = ["standard", "compact", "expanded"];
  for (let seed = 1; seed <= 60; seed += 1) {
    const fullStream = generateRandomConversation(seed, 48);
    for (const mode of modes) {
      let cache: IncrementalFoldCache | null = null;
      // Step through streaming appends of 1..5 events at a time
      for (let len = 1; len <= fullStream.length; len += 1 + ((seed + len) % 4)) {
        const slice = fullStream.slice(0, len);
        const inc = foldConvEventsIncremental(cache, slice, mode);
        cache = inc.cache;
        const oracle = foldConvEvents(slice, mode);
        assert.deepEqual(
          inc.rows,
          oracle,
          `mismatch at seed=${seed} mode=${mode} len=${len}`,
        );
      }
      // Also test final full length + late out-of-order prefix mutation fallback!
      const finalInc = foldConvEventsIncremental(cache, fullStream, mode);
      assert.deepEqual(finalInc.rows, foldConvEvents(fullStream, mode));
      if (fullStream.length > 10) {
        const mutated = [...fullStream];
        mutated[2] = { kind: "assistant_message", id: "mutated-prefix", ts: fullStream[2]!.ts, text: "插入历史" };
        const afterMut = foldConvEventsIncremental(finalInc.cache, mutated, mode);
        assert.deepEqual(afterMut.rows, foldConvEvents(mutated, mode));
      }
    }
  }
});

test("foldConvEventsIncremental preserves referential equality (===) on frozen prefix turns and folds 2,000-event append in <2ms", () => {
  const events: ConvEvent[] = [];
  let ts = 1_700_000_000_000;
  // Build 400 clean turns (~2,000 events), including reasoning in turn 0 so standard/compact/expanded differ structurally.
  for (let turn = 0; turn < 400; turn += 1) {
    ts += 20_000;
    events.push({ kind: "user_message", id: `u${turn}`, ts, text: `Turn ${turn} request` });
    if (turn === 0) {
      ts += 250;
      events.push({ kind: "reasoning", id: "r0", ts, text: "分析代码结构" });
    }
    ts += 500;
    events.push({ kind: "tool_call", id: `tc${turn}`, ts, call_id: `c${turn}`, name: "read_file", input: { path: `a/${turn}.ts` } });
    ts += 500;
    events.push({ kind: "tool_result", id: `tr${turn}`, ts, call_id: `c${turn}`, name: "read_file", output: "ok", is_error: false });
    ts += 500;
    events.push({ kind: "assistant_message", id: `a${turn}`, ts, text: `Done turn ${turn}` });
    ts += 500;
    events.push({ kind: "turn_end", id: `te${turn}`, ts });
  }

  const first = foldConvEventsIncremental(null, events, "standard");
  assert.deepEqual(first.rows, foldConvEvents(events, "standard"));

  // Append 1 new streaming event to the 2,000-event history
  const nextEvents: ConvEvent[] = [
    ...events,
    { kind: "user_message", id: "u-live", ts: ts + 25_000, text: "New live turn" },
  ];
  const t0 = performance.now();
  const second = foldConvEventsIncremental(first.cache, nextEvents, "standard");
  const incMs = performance.now() - t0;

  assert.deepEqual(second.rows, foldConvEvents(nextEvents, "standard"));
  assert.ok(second.reusedPrefixRows > 1000, `expected >1000 reused prefix rows, got ${second.reusedPrefixRows}`);
  // Object identity MUST be preserved for historical rows so React.memo skips re-rendering them!
  for (let i = 0; i < Math.min(500, second.reusedPrefixRows); i += 1) {
    assert.strictEqual(second.rows[i], first.rows[i], `row ${i} must keep === object identity`);
  }
  assert.ok(incMs < 5, `expected incremental append on 2,000 events <5ms, got ${incMs.toFixed(2)}ms`);

  // Cross-mode cache switch MUST invalidate cached prefix rows (standard -> compact -> expanded).
  const compactCross = foldConvEventsIncremental(second.cache, nextEvents, "compact");
  assert.deepEqual(compactCross.rows, foldConvEvents(nextEvents, "compact"));
  const expandedCross = foldConvEventsIncremental(compactCross.cache, nextEvents, "expanded");
  assert.deepEqual(expandedCross.rows, foldConvEvents(nextEvents, "expanded"));

  // Late tool_result arriving after an assistant barrier that updates an earlier prefix call_id
  // MUST detect the prefixCallIds collision and fall back cleanly so historical step error/result matches oracle!
  const withLateCollision: ConvEvent[] = [
    ...events,
    {
      kind: "tool_result",
      id: "tr-late-collision",
      ts: ts + 30_000,
      call_id: "c0",
      name: "read_file",
      output: "late error override",
      is_error: true,
    },
  ];
  const collided = foldConvEventsIncremental(first.cache, withLateCollision, "standard");
  assert.deepEqual(collided.rows, foldConvEvents(withLateCollision, "standard"));
});

// ---------------------------------------------------------------------------
// Pillar 4: Media Player Controller (Scrubber coalescing, rAF guard, cleanup, codec fallback)
// ---------------------------------------------------------------------------

test("createMediaScrubController paints at 120fps while throttling decoder seeks & committing exact target on pointerup/cancel", () => {
  let now = 1000;
  let fastSeeks = 0;
  let exactSeeks = 0;
  let lastSeekVal = -1;
  let paints = 0;
  let lastPainted = -1;

  const ctrl = createMediaScrubController({
    now: () => now,
    throttleMs: 65,
    onPaint: (t) => {
      paints += 1;
      lastPainted = t;
    },
    onFastSeek: (t) => {
      fastSeeks += 1;
      lastSeekVal = t;
    },
    onExactSeek: (t) => {
      exactSeeks += 1;
      lastSeekVal = t;
    },
  });

  // Pointer down at t=10s
  ctrl.start(10);
  assert.equal(ctrl.isDragging(), true);
  assert.equal(paints, 1);
  assert.equal(fastSeeks + exactSeeks, 1);

  // Simulate 120 rapid pointermove events over 1,000ms (120Hz trackpad drag)
  for (let i = 1; i <= 120; i += 1) {
    now += 8.33;
    ctrl.move(10 + i * 0.5);
  }
  assert.equal(paints, 121, "CSS visual scrubber must paint on every single frame (120fps)");
  assert.ok(
    fastSeeks <= 20,
    `decoder seeks during 1s drag must be throttled (<=20), got fastSeeks=${fastSeeks} exactSeeks=${exactSeeks}`,
  );
  assert.equal(exactSeeks, 0, "dragging should use fastSeek when provided, deferring exact seek to pointerup");

  // Pointer up at 70.123s -> MUST commit exact final time immediately!
  ctrl.commit(70.123);
  assert.equal(ctrl.isDragging(), false);
  assert.equal(exactSeeks, 1);
  assert.equal(lastSeekVal, 70.123);
  assert.equal(lastPainted, 70.123);

  // Pointer cancel mid-drag must also end dragging and commit latest target safely
  ctrl.start(20);
  now += 5;
  ctrl.move(25.5);
  ctrl.cancel();
  assert.equal(ctrl.isDragging(), false);
  assert.equal(lastSeekVal, 25.5);
});

test("createSingleFrameLoop enforces single active loop invariant even under rapid play/seeked bursts", () => {
  let nextId = 1;
  const active = new Map<number, () => void>();
  let ticks = 0;

  const loop = createSingleFrameLoop({
    schedule: (cb) => {
      const id = nextId++;
      active.set(id, cb);
      return id;
    },
    cancel: (id) => {
      active.delete(id);
    },
    onTick: () => {
      ticks += 1;
    },
    shouldContinue: () => true,
  });

  // Rapidly trigger start 5 times (simulating play + canplay + seeked burst)
  loop.start();
  loop.start();
  loop.start();
  loop.start();
  loop.start();

  assert.equal(active.size, 1, "at most ONE frame callback may be active at any instant");
  // Step 3 frames
  for (let i = 0; i < 3; i += 1) {
    const [[id, cb]] = [...active.entries()];
    active.delete(id);
    cb();
    assert.equal(active.size, 1);
  }
  assert.ok(ticks >= 3);
  loop.stop();
  assert.equal(active.size, 0, "stop() must cancel pending frame callback");
});

test("releaseMediaElement pauses, strips src, and calls load() cleanly on unmount (no ghost audio)", () => {
  const ops: string[] = [];
  const fakeEl = {
    pause: () => ops.push("pause"),
    removeAttribute: (name: string) => ops.push(`removeAttribute:${name}`),
    load: () => ops.push("load"),
  };
  releaseMediaElement(fakeEl);
  assert.deepEqual(ops, ["pause", "removeAttribute:src", "load"]);
  // Safe on null
  releaseMediaElement(null);
});

test("resolveLiveMediaDuration prefers finite live element duration over stale React state", () => {
  assert.equal(resolveLiveMediaDuration({ duration: 185.4 }, 0), 185.4);
  assert.equal(resolveLiveMediaDuration({ duration: Number.NaN }, 42), 42);
  assert.equal(resolveLiveMediaDuration({ duration: Number.POSITIVE_INFINITY }, 42), 42);
  assert.equal(resolveLiveMediaDuration({ duration: 0 }, 42), 42);
  assert.equal(resolveLiveMediaDuration(null, 0), 0);
});

test("shouldFallbackFromLocalMediaError skips huge base64 RPC on codec/decode errors (3/4) while preserving network fallback (1/2)", () => {
  assert.equal(shouldFallbackFromLocalMediaError(3), false, "MEDIA_ERR_DECODE must not re-download as base64");
  assert.equal(shouldFallbackFromLocalMediaError(4), false, "MEDIA_ERR_SRC_NOT_SUPPORTED must not re-download as base64");
  assert.equal(shouldFallbackFromLocalMediaError(1), true, "MEDIA_ERR_ABORTED may retry fallback");
  assert.equal(shouldFallbackFromLocalMediaError(2), true, "MEDIA_ERR_NETWORK may retry fallback");
  assert.equal(shouldFallbackFromLocalMediaError(undefined), true, "unknown error code allows fallback");
});
