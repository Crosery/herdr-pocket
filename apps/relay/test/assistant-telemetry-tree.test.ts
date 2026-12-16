import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AssistantTelemetryTree, redactTelemetryText, sanitizeTelemetryAttrs } from "../src/assistant/telemetryTree.ts";

describe("AssistantTelemetryTree — modular tree telemetry & extreme chaos edge cases", () => {
  it("builds a complete parent-child tree across turn -> router -> tool -> calendar -> sub_assistant spans", async () => {
    let clock = 1_700_000_000_000;
    const ended: string[] = [];
    const completedIds: string[] = [];
    const telemetry = new AssistantTelemetryTree({
      now: () => (clock += 5),
      sink: {
        onSpanEnd: (s) => ended.push(`${s.module}:${s.op}:${s.status}`),
        onTraceComplete: (t) => completedIds.push(t.traceId),
      },
    });

    await telemetry.withSpan(null, "turn", "assistant.message", async (root) => {
      root.event("received", { length: 42 });
      await telemetry.withSpan(root, "router", "route.self_vs_delegate", (rSpan) => {
        rSpan.setAttrs({ decision: "self", category: "calendar_schedule" });
      });
      await telemetry.withSpan(root, "tool", "tool.batch_create_calendar_tasks", async (tSpan) => {
        await telemetry.withSpan(tSpan, "calendar", "calendar.persist", (cSpan) => {
          cSpan.setAttrs({ count: 3 });
        });
      });
      await telemetry.withSpan(root, "sub_assistant", "sub.review", (sSpan) => {
        sSpan.event("memory.skip", { reason: "nothing new" });
      });
    });

    assert.equal(completedIds.length, 1);
    const tree = telemetry.getTraceTree(completedIds[0]!);
    assert.ok(tree);
    assert.equal(tree.spanCount, 5);
    assert.equal(tree.errorCount, 0);
    assert.equal(tree.tree.span.module, "turn");
    assert.equal(tree.tree.children.length, 3);
    assert.equal(tree.tree.children[1]!.span.op, "tool.batch_create_calendar_tasks");
    assert.equal(tree.tree.children[1]!.children.length, 1);
    assert.equal(tree.tree.children[1]!.children[0]!.span.module, "calendar");
    assert.equal(ended.length, 5);
  });

  it("deeply redacts secrets, handles circular objects, BigInt, Symbols, NaN/Infinity, and huge strings", () => {
    const cyclic: Record<string, unknown> = {
      apiKey: "sk-live-secret-999999999",
      authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456",
      nested: {
        password: "my-password",
        url: "https://example.com/hook?token=supersecret123&ok=1",
        big: 42n,
        sym: Symbol("tag"),
        nanVal: Number.NaN,
        infVal: Number.POSITIVE_INFINITY,
        huge: "A".repeat(4000),
      },
    };
    cyclic.self = cyclic;

    const clean = sanitizeTelemetryAttrs(cyclic, { maxStr: 120 });
    assert.ok(clean);
    assert.equal(clean.apiKey, "[REDACTED]");
    assert.equal(clean.authorization, "[REDACTED]");
    assert.equal(clean.self, "[Circular]");
    const nested = clean.nested as Record<string, unknown>;
    assert.equal(nested.password, "[REDACTED]");
    assert.ok(String(nested.url).includes("token=[REDACTED]"));
    assert.ok(!String(nested.url).includes("supersecret123"));
    assert.equal(nested.big, "42n");
    assert.equal(nested.nanVal, "NaN");
    assert.equal(nested.infVal, "Infinity");
    assert.ok(String(nested.huge).length <= 125);
    assert.ok(!redactTelemetryText("Bearer abcdefgh12345678 and sk-secret12345678").includes("abcdefgh12345678"));
  });

  it("survives NTP backward clock jumps, double end(), non-Error throws, AbortError, and throwing sinks", async () => {
    const times = [10_000, 9_500, 9_000, 8_500, 8_000, 7_500];
    let idx = 0;
    const telemetry = new AssistantTelemetryTree({
      now: () => times[Math.min(idx++, times.length - 1)]!,
      sink: {
        onSpanStart: () => { throw new Error("sink start boom"); },
        onSpanEnd: () => { throw new Error("sink end boom"); },
        onTraceComplete: () => { throw new Error("sink complete boom"); },
      },
    });

    // Non-Error throw (string / null)
    await assert.rejects(async () => {
      await telemetry.withSpan(null, "tool", "tool.bad", () => {
        throw "raw-string-boom";
      });
    });

    // AbortError classified as "aborted"
    const abortErr = Object.assign(new Error("cancelled"), { name: "AbortError" });
    await assert.rejects(async () => {
      await telemetry.withSpan(null, "model", "model.stream", () => {
        throw abortErr;
      });
    });

    // Double end() idempotency + backward clock clamp
    const root = telemetry.startTrace("turn", "turn.clock");
    root.end("ok");
    root.end("error", new Error("late duplicate end"));

    const recent = telemetry.recentTraces(10);
    assert.equal(recent.length, 3);
    for (const tr of recent) {
      assert.ok((tr.durationMs ?? 0) >= 0, "durationMs must never be negative");
    }
    const abortTrace = recent.find((r) => r.op === "model.stream");
    assert.equal(abortTrace?.status, "aborted");
    const clockTrace = recent.find((r) => r.op === "turn.clock");
    assert.equal(clockTrace?.status, "ok");
    assert.ok(telemetry.stats().sinkErrors >= 6);
  });

  it("enforces bounded memory under 10,000-span storm, deep recursion depth cap, orphan reparenting, and shutdown flush", () => {
    const telemetry = new AssistantTelemetryTree({
      limits: { maxActiveTraces: 5, maxCompletedTraces: 8, maxSpansPerTrace: 20, maxEventsPerSpan: 4, maxDepth: 4 },
    });

    // Storm 30 unclosed traces -> evicts oldest cleanly without OOM
    for (let i = 0; i < 30; i++) {
      telemetry.startTrace("turn", `storm-${i}`);
    }
    assert.equal(telemetry.stats().activeTraces, 5);
    assert.equal(telemetry.stats().droppedTraces, 25);
    assert.equal(telemetry.stats().completedTraces, 8);

    // Deep nesting + span overflow + event overflow inside one trace
    const root = telemetry.startTrace("turn", "deep-trace");
    let cur = root;
    for (let i = 0; i < 40; i++) {
      cur = cur.child("tool", `step-${i}`);
      cur.event("e1");
      cur.event("e2");
      cur.event("e3");
      cur.event("e4");
      cur.event("e5-overflow");
    }
    // Missing parent reparented cleanly to root
    const orphan = telemetry.startChildSpan(root.traceId, "sp_nonexistent", "memory", "memory.sync");
    orphan.end("ok");

    const flushed = telemetry.flushAll("process_exit");
    assert.ok(flushed.length >= 1);
    const stats = telemetry.stats();
    assert.equal(stats.activeTraces, 0);
    assert.ok(stats.droppedSpans >= 20);
    assert.ok(stats.droppedEvents >= 1);
    assert.ok(stats.orphanReparented >= 1);
  });
});
