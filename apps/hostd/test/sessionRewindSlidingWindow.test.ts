import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { buildSessionPageSnapshot, compareSessionPos, detectSessionPageRewind } from "../src/sessionRewind.ts";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "d/hc:t1",
    deviceId: "d",
    source: "hc",
    localId: "t1",
    harness: "antigravity",
    title: "Project Core Concepts And Testing",
    where: "workspace",
    cwd: "/tmp/demo",
    status: "working",
    statusSince: 1_700_000_000_000,
    isShell: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function mkConv(index: number, session: string, opts?: { ts?: number; pos?: number; kind?: ConvEvent["kind"] }): ConvEvent {
  const pos = String(opts?.pos ?? 10_000_000 + index * 500);
  const ts = opts?.ts ?? 1_796_366_000_000 + index * 1000;
  const kind = opts?.kind ?? (index % 3 === 0 ? "reasoning" : index % 3 === 1 ? "tool_call" : "tool_result");
  if (kind === "reasoning") {
    return { id: `s${index}:r`, session, ts, pos, kind: "reasoning", text: `Reasoning step ${index}` };
  }
  if (kind === "tool_call") {
    return {
      id: `s${index}:c0`,
      session,
      ts,
      pos,
      kind: "tool_call",
      call_id: `call-${index}`,
      name: "read_file",
      input: { path: `/tmp/f-${index}.ts` },
    };
  }
  if (kind === "tool_result") {
    return {
      id: `s${index}`,
      session,
      ts,
      pos,
      kind: "tool_result",
      call_id: `call-${index - 1}`,
      name: "read_file",
      output: "ok",
      is_error: false,
    };
  }
  if (kind === "system") {
    return { id: `s${index}:sys`, session, ts, pos, kind: "system", subtype: "command_output", summary: "/cost", text: "ok" };
  }
  return { id: `s${index}:a`, session, ts, pos, kind: "assistant_message", text: `Reply ${index}` };
}

describe("Host session stream rewind detection & sliding-window safety (v0.2.87 ChatUI bottom-void root cause)", () => {
  test("compareSessionPos orders decimal byte-offset cursors numerically, not lexicographically", () => {
    assert.equal(compareSessionPos("9999", "10000"), -1);
    assert.equal(compareSessionPos("19701193", "19602734"), 1);
    assert.equal(compareSessionPos("19602734", "19602734"), 0);
  });

  test("detectSessionPageRewind never false-triggers on <40 cleaned sliding windows when more=true", () => {
    const S = "antigravity:42c4eb6d-f5bd-4847-891c-3c8ce4491c7a";
    // Simulate a 200-step session where Uniflo returns 40 raw events and cleanEvent strips 10 usage events -> 30 cleaned events
    const full = Array.from({ length: 200 }, (_, i) => mkConv(9000 + i, S));
    let snap = buildSessionPageSnapshot(full.slice(100, 130), true);

    for (let end = 131; end <= 180; end += 1) {
      const window30 = full.slice(end - 30, end);
      assert.equal(window30.length, 30);
      assert.equal(
        detectSessionPageRewind(snap, { events: window30, more: true }),
        "none",
        `sliding window ending at ${end} with 30 cleaned events (<40) and more=true must NOT trigger false rewind`,
      );
      snap = buildSessionPageSnapshot(window30, true);
    }
  });

  test("detectSessionPageRewind handles same-second >40-event forward bursts via monotonic pos", () => {
    const S = "antigravity:burst-test";
    const sameTs = 1_796_366_186_000;
    const prevEvents = Array.from({ length: 30 }, (_, i) => mkConv(100 + i, S, { ts: sameTs, pos: 1_000 + i * 10 }));
    const nextBurst = Array.from({ length: 30 }, (_, i) => mkConv(200 + i, S, { ts: sameTs, pos: 5_000 + i * 10 }));
    const snap = buildSessionPageSnapshot(prevEvents, true);
    assert.equal(detectSessionPageRewind(snap, { events: nextBurst, more: true }), "none");

    // Genuine deep rewind (pos moves strictly backward in the same second) MUST still be detected
    const rewoundEvents = Array.from({ length: 30 }, (_, i) => mkConv(20 + i, S, { ts: sameTs, pos: 200 + i * 10 }));
    assert.equal(detectSessionPageRewind(snap, { events: rewoundEvents, more: true }), "rewind");
  });

  test("detectSessionPageRewind treats empty filtered tail (more=true) as empty_filtered, not clear", () => {
    const S = "antigravity:usage-burst";
    const prevEvents = Array.from({ length: 30 }, (_, i) => mkConv(100 + i, S));
    const snap = buildSessionPageSnapshot(prevEvents, true);
    assert.equal(detectSessionPageRewind(snap, { events: [], more: true }), "empty_filtered");
    assert.equal(detectSessionPageRewind(snap, { events: [], more: false }), "clear");
  });

  test("detectSessionPageRewind ignores system command coalescing shifts while catching genuine rewinds", () => {
    const S = "claude:coalesce";
    const prevEvents: ConvEvent[] = [
      mkConv(1, S, { kind: "assistant_message" }),
      mkConv(2, S, { kind: "system" }),
      mkConv(3, S, { kind: "assistant_message" }),
    ];
    const snap = buildSessionPageSnapshot(prevEvents, true);
    // System event coalesced away while non-system events remain intact
    const afterCoalesce: ConvEvent[] = [prevEvents[0]!, prevEvents[2]!, mkConv(4, S, { kind: "assistant_message" })];
    assert.equal(detectSessionPageRewind(snap, { events: afterCoalesce, more: true }), "none");

    // Genuine partial rewind deleting non-system tail event #3 while keeping #1
    const afterRewind: ConvEvent[] = [prevEvents[0]!];
    assert.equal(detectSessionPageRewind(snap, { events: afterRewind, more: true }), "rewind");
  });

  test("end-to-end Host session stream: 20 live sliding ticks with 30/40 cleaned events emit ZERO session_replace frames", async () => {
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    const x = h as unknown as {
      agents: Agent[];
      send: (f: Record<string, unknown>) => void;
      handleStreamSubscribe: (f: Record<string, unknown>) => Promise<void>;
    };
    const S = "antigravity:42c4eb6d-f5bd-4847-891c-3c8ce4491c7a";
    x.agents = [makeAgent({ sessionKey: S })];
    const sent: Array<Record<string, unknown>> = [];
    x.send = (f) => sent.push(f);
    h.sessionPollLiveMs = 15;
    h.uniflo.live = true;

    const allEvents = Array.from({ length: 420 }, (_, i) => mkConv(8800 + i, S));
    let headIdx = 320;
    const liveSlot: { cb: ((e: ConvEvent | null) => void) | null } = { cb: null };
    const requestedLimits: number[] = [];

    h.uniflo.events = async (_key, limit = 80) => {
      requestedLimits.push(limit);
      // Simulate cleanEvent stripping 25% usage events from every raw page
      const cleanedCount = Math.min(headIdx, Math.max(1, Math.floor(limit * 0.75)));
      const slice = allEvents.slice(headIdx - cleanedCount, headIdx);
      const hasMore = headIdx - cleanedCount > 0;
      return {
        events: slice,
        more: hasMore,
        nextBefore: hasMore ? (slice[0]?.pos ?? null) : null,
      };
    };
    h.uniflo.onEvents = (_k, fn) => {
      liveSlot.cb = fn;
      return () => {
        liveSlot.cb = null;
      };
    };

    try {
      await x.handleStreamSubscribe({
        type: "stream_subscribe",
        id: "sess-slide",
        from: "desktop",
        stream: "session",
        params: { agent: "d/hc:t1" },
      });
      await new Promise((r) => setTimeout(r, 35));

      for (let step = 0; step < 20; step += 1) {
        headIdx += 2;
        liveSlot.cb?.(null);
        await new Promise((r) => setTimeout(r, 12));
      }

      const replaceFrames = sent.filter(
        (f) => f.type === "stream_event" && f.id === "sess-slide" && (f.event as { kind?: string })?.kind === "session_replace",
      );
      assert.equal(
        replaceFrames.length,
        0,
        `expected ZERO false session_replace frames during 20 live sliding ticks, got ${replaceFrames.length}`,
      );

      // Now trigger a GENUINE long-session rewind back by 15 events: MUST emit session_replace
      // fetched with limit=200 AND carrying `more: true` + valid `nextBefore`!
      headIdx -= 15;
      liveSlot.cb?.(null);
      await new Promise((r) => setTimeout(r, 45));

      const afterRewind = sent.filter(
        (f) => f.type === "stream_event" && f.id === "sess-slide" && (f.event as { kind?: string })?.kind === "session_replace",
      );
      assert.equal(afterRewind.length, 1, "genuine long-session rewind must emit exactly one session_replace");
      const ev = afterRewind[0]!.event as {
        sessionKey: string;
        events: ConvEvent[];
        reason?: string;
        more?: boolean;
        nextBefore?: string | null;
      };
      assert.equal(ev.sessionKey, S);
      assert.equal(ev.reason, "rewind");
      assert.equal(ev.more, true);
      assert.ok(typeof ev.nextBefore === "string" && ev.nextBefore.length > 0, "session_replace must preserve nextBefore cursor");
      assert.ok(ev.events.length >= 100, `long-session rewind must backfill a full 200-raw-event page, got ${ev.events.length}`);
      assert.ok(requestedLimits.includes(200), "long-session rewind must request limit=200 from uniflo.events");
    } finally {
      h.stop();
    }
  });

  test("end-to-end Host session rotation (rebindSession) fetches limit=200 and includes more + nextBefore", async () => {
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    const x = h as unknown as {
      agents: Agent[];
      send: (f: Record<string, unknown>) => void;
      handleStreamSubscribe: (f: Record<string, unknown>) => Promise<void>;
      streamMeta: Map<string, { rebindSession?: (nextKey: string) => void }>;
    };
    const S1 = "antigravity:session-old";
    const S2 = "antigravity:session-new";
    x.agents = [makeAgent({ sessionKey: S1 })];
    const sent: Array<Record<string, unknown>> = [];
    x.send = (f) => sent.push(f);
    h.sessionPollLiveMs = 15;
    h.uniflo.live = true;

    const eventsS1 = Array.from({ length: 40 }, (_, i) => mkConv(100 + i, S1));
    const eventsS2 = Array.from({ length: 300 }, (_, i) => mkConv(500 + i, S2));
    const limitsByKey: Array<{ key: string; limit: number }> = [];

    h.uniflo.events = async (key, limit = 80) => {
      limitsByKey.push({ key, limit });
      const src = key === S2 ? eventsS2 : eventsS1;
      const cleaned = Math.min(src.length, Math.max(1, Math.floor(limit * 0.75)));
      const slice = src.slice(src.length - cleaned);
      const more = src.length - cleaned > 0;
      return { events: slice, more, nextBefore: more ? (slice[0]?.pos ?? null) : null };
    };
    h.uniflo.onEvents = () => () => {};

    try {
      await x.handleStreamSubscribe({
        type: "stream_subscribe",
        id: "sess-rot",
        from: "desktop",
        stream: "session",
        params: { agent: "d/hc:t1" },
      });
      await new Promise((r) => setTimeout(r, 35));

      const meta = x.streamMeta.get("sess-rot");
      assert.ok(meta?.rebindSession, "session stream must expose rebindSession");
      meta!.rebindSession!(S2);
      await new Promise((r) => setTimeout(r, 50));

      const rotFrame = sent.find(
        (f) => f.type === "stream_event" && f.id === "sess-rot" && (f.event as { kind?: string })?.kind === "session_replace",
      );
      assert.ok(rotFrame, "rebindSession must emit session_replace");
      const ev = rotFrame!.event as {
        sessionKey: string;
        events: ConvEvent[];
        reason?: string;
        more?: boolean;
        nextBefore?: string | null;
      };
      assert.equal(ev.sessionKey, S2);
      assert.equal(ev.reason, "rotate");
      assert.equal(ev.more, true);
      assert.ok(typeof ev.nextBefore === "string" && ev.nextBefore.length > 0);
      assert.ok(ev.events.length >= 140, `rotate session_replace must carry full 200-raw page, got ${ev.events.length}`);
      assert.ok(limitsByKey.some((r) => r.key === S2 && r.limit === 200));
    } finally {
      h.stop();
    }
  });

  test("chaos stress: 400 randomized stream transitions yield 0 false rewinds and 100% true-rewind recall", () => {
    const S = "antigravity:chaos-rewind";
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const full = Array.from({ length: 1200 }, (_, i) => mkConv(1 + i, S));
    let head = 300;
    let snap = buildSessionPageSnapshot(full.slice(head - 30, head), true);
    let falsePositives = 0;
    let missedRewinds = 0;
    let trueRewinds = 0;

    for (let t = 0; t < 400; t += 1) {
      const r = rand();
      if (r < 0.08 && head > 80) {
        // Genuine rewind (either shallow 3..12 or deep 45..70)
        const delta = rand() < 0.5 ? 3 + Math.floor(rand() * 10) : 45 + Math.floor(rand() * 25);
        head = Math.max(10, head - delta);
        trueRewinds += 1;
        const winSize = 25 + Math.floor(rand() * 14);
        const start = Math.max(0, head - winSize);
        const slice = full.slice(start, head);
        const more = start > 0;
        const verdict = detectSessionPageRewind(snap, { events: slice, more });
        if (verdict !== "rewind") missedRewinds += 1;
        snap = buildSessionPageSnapshot(slice, more);
      } else if (r < 0.14) {
        // Empty filtered tail (all 40 raw events were usage/system noise)
        const verdict = detectSessionPageRewind(snap, { events: [], more: true });
        if (verdict !== "empty_filtered") falsePositives += 1;
      } else {
        // Normal forward growth: +0..+55 events (including same-second bursts)
        const advance = rand() < 0.15 ? 42 + Math.floor(rand() * 15) : Math.floor(rand() * 6);
        head = Math.min(full.length, head + advance);
        const winSize = 24 + Math.floor(rand() * 15);
        const start = Math.max(0, head - winSize);
        const slice = full.slice(start, head);
        const more = start > 0;
        const verdict = detectSessionPageRewind(snap, { events: slice, more });
        if (verdict !== "none") falsePositives += 1;
        snap = buildSessionPageSnapshot(slice, more);
      }
    }

    assert.equal(falsePositives, 0, "zero false-positive rewinds allowed across 400 chaotic ticks");
    assert.ok(trueRewinds >= 10, `expected >= 10 simulated true rewinds, got ${trueRewinds}`);
    assert.equal(missedRewinds, 0, "zero missed true rewinds allowed");
  });
});
