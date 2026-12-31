import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { WebSocket } from "ws";
import type { Notice } from "@herdr-pocket/protocol";
import {
  classifyNoticeForPushGate,
  PUSH_GATE_BLOCKING_COALESCE_WINDOW_MS,
  PUSH_GATE_COMPLETION_COOLDOWN_MS,
  PUSH_GATE_STARTUP_SILENCE_MS,
  PushAlertGate,
} from "../src/pushAlertGate.ts";
import { Relay } from "../src/server.ts";

describe("relay pushAlertGate (three-clock phone push noise reduction)", () => {
  test("Clock 1: enforces 20s startup silence for relay boot and per-session boot while allowing reminders", () => {
    let clock = 100_000;
    const gate = new PushAlertGate({ now: () => clock });

    // Within 20s of relay boot -> suppressed.
    const d1 = gate.evaluate({ sessionKey: "host/hc:a1", category: "completion" });
    assert.equal(d1.allow, false);
    assert.equal(d1.reason, "suppressed_startup_silence");
    assert.equal(d1.retryAfterMs, PUSH_GATE_STARTUP_SILENCE_MS);

    // Reminders explicitly bypass startup silence.
    const reminder = gate.evaluate({
      sessionKey: "host/hc:a1",
      category: "reminder",
      bypassStartupSilence: true,
    });
    assert.equal(reminder.allow, true);

    // At 19,999ms still suppressed; at 20,000ms allowed.
    clock = 100_000 + PUSH_GATE_STARTUP_SILENCE_MS - 1;
    assert.equal(gate.evaluate({ sessionKey: "host/hc:a1", category: "blocking" }).allow, false);

    clock = 100_000 + PUSH_GATE_STARTUP_SILENCE_MS;
    assert.equal(gate.evaluate({ sessionKey: "host/hc:a1", category: "blocking" }).allow, true);

    // Per-session startup silence: a freshly launched session gets its own 20s grace.
    gate.recordSessionStart("host/hc:fresh", clock);
    clock += PUSH_GATE_STARTUP_SILENCE_MS - 500;
    const freshEarly = gate.evaluate({ sessionKey: "host/hc:fresh", category: "completion" });
    assert.equal(freshEarly.allow, false);
    assert.equal(freshEarly.reason, "suppressed_startup_silence");
    assert.equal(freshEarly.retryAfterMs, 500);

    clock += 500;
    assert.equal(gate.evaluate({ sessionKey: "host/hc:fresh", category: "completion" }).allow, true);
  });

  test("Clock 2: coalesces repeated user-intervention blocking alerts within 120s and respects acknowledge/fingerprint", () => {
    let clock = 500_000;
    const gate = new PushAlertGate({ now: () => clock, startupSilenceMs: 0 });

    const first = gate.evaluate({
      sessionKey: "host/hc:t1",
      category: "blocking",
      dedupFingerprint: "perm:rm-dist",
    });
    assert.equal(first.allow, true);

    // Repeated same-incident alert inside 120s is coalesced.
    clock += 30_000;
    const dup1 = gate.evaluate({
      sessionKey: "host/hc:t1",
      category: "blocking",
      dedupFingerprint: "perm:rm-dist",
    });
    assert.equal(dup1.allow, false);
    assert.equal(dup1.reason, "suppressed_blocking_coalesce");
    assert.equal(dup1.suppressedCount, 1);
    assert.equal(dup1.retryAfterMs, PUSH_GATE_BLOCKING_COALESCE_WINDOW_MS - 30_000);

    // A genuinely different incident fingerprint on the same session is NOT masked.
    const otherIncident = gate.evaluate({
      sessionKey: "host/hc:t1",
      category: "blocking",
      dedupFingerprint: "auth:expired",
    });
    assert.equal(otherIncident.allow, true);

    // At 119,999ms still coalesced; at 120,000ms allowed again with prior suppressed count reported.
    clock = 500_000 + PUSH_GATE_BLOCKING_COALESCE_WINDOW_MS - 1;
    const dup2 = gate.evaluate({
      sessionKey: "host/hc:t1",
      category: "blocking",
      dedupFingerprint: "perm:rm-dist",
    });
    assert.equal(dup2.allow, false);
    assert.equal(dup2.suppressedCount, 2);

    clock = 500_000 + PUSH_GATE_BLOCKING_COALESCE_WINDOW_MS;
    const reopened = gate.evaluate({
      sessionKey: "host/hc:t1",
      category: "blocking",
      dedupFingerprint: "perm:rm-dist",
    });
    assert.equal(reopened.allow, true);
    assert.equal(reopened.suppressedCount, 2);

    // Acknowledging clears the coalesce window immediately.
    gate.acknowledgeBlocking("host/hc:t1", "perm:rm-dist");
    clock += 1_000;
    assert.equal(
      gate.evaluate({ sessionKey: "host/hc:t1", category: "blocking", dedupFingerprint: "perm:rm-dist" }).allow,
      true,
    );
  });

  test("Clock 3: enforces 60s completion cooldown independently of blocking alerts and other sessions", () => {
    let clock = 900_000;
    const gate = new PushAlertGate({ now: () => clock, startupSilenceMs: 0 });

    assert.equal(gate.evaluate({ sessionKey: "host/hc:s1", category: "completion" }).allow, true);

    // Repeat completion within 60s is suppressed.
    clock += 20_000;
    const sup = gate.evaluate({ sessionKey: "host/hc:s1", category: "completion" });
    assert.equal(sup.allow, false);
    assert.equal(sup.reason, "suppressed_completion_cooldown");
    assert.equal(sup.retryAfterMs, PUSH_GATE_COMPLETION_COOLDOWN_MS - 20_000);

    // Another session is unaffected.
    assert.equal(gate.evaluate({ sessionKey: "host/hc:s2", category: "completion" }).allow, true);

    // A real blocking alert on the same session is NEVER suppressed by completion cooldown.
    assert.equal(gate.evaluate({ sessionKey: "host/hc:s1", category: "blocking" }).allow, true);

    // After 60s, completion for s1 is allowed again.
    clock = 900_000 + PUSH_GATE_COMPLETION_COOLDOWN_MS;
    assert.equal(gate.evaluate({ sessionKey: "host/hc:s1", category: "completion" }).allow, true);
  });

  test("bounds internal state Maps and prunes stale entries to prevent memory leaks", () => {
    let clock = 1_000_000;
    const gate = new PushAlertGate({
      now: () => clock,
      startupSilenceMs: 0,
      maxTrackedKeys: 32,
      staleEntryTtlMs: 60_000,
    });

    for (let i = 0; i < 500; i += 1) {
      gate.recordSessionStart(`host/hc:s${i}`, clock - 30_000);
      gate.evaluate({ sessionKey: `host/hc:s${i}`, category: "blocking", dedupFingerprint: `f${i}` });
      gate.evaluate({ sessionKey: `host/hc:s${i}`, category: "completion" });
    }
    assert.ok(gate.trackedBlockingCount <= 32);
    assert.ok(gate.trackedCompletionCount <= 32);
    assert.ok(gate.trackedSessionStartCount <= 32);

    clock += 120_000;
    const pruned = gate.pruneStale(clock);
    assert.ok(pruned > 0);
    assert.equal(gate.trackedBlockingCount, 0);
    assert.equal(gate.trackedCompletionCount, 0);
  });

  test("classifies Notice payloads accurately and gates live Relay /v1/notify push frames", async () => {
    const doneNotice: Notice = {
      id: "n-done-1",
      kind: "done",
      title: "构建任务 · 跑完了",
      body: "全部检查通过。",
      verdict: "ok",
      agent: "host1/hc:t1",
      ts: 1,
    };
    const blockedNotice: Notice = {
      id: "n-blk-1",
      kind: "blocked",
      title: "构建任务 · 等你",
      body: "需要确认是否继续。",
      verdict: "decide",
      agent: "host1/hc:t1",
      urgent: true,
      ts: 2,
    };
    const reminderNotice: Notice = {
      id: "n-rem-1",
      kind: "reminder",
      title: "提醒",
      body: "到点了",
      ts: 3,
    };
    assert.equal(classifyNoticeForPushGate(doneNotice).category, "completion");
    assert.equal(classifyNoticeForPushGate(blockedNotice).category, "blocking");
    assert.equal(classifyNoticeForPushGate(reminderNotice).bypassStartupSilence, true);

    // Real Relay /v1/notify integration with deterministic clock.
    const dir = mkdtempSync(join(tmpdir(), "pocket-push-gate-"));
    let fakeNow = 2_000_000;
    const adminToken = "push-gate-test-admin-token-0123456789";
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken,
      log: () => {},
      pushAlertGate: { now: () => fakeNow },
    });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    try {
      const codeRes = await fetch(`${base}/v1/pair/codes`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ kind: "viewer" }),
      });
      const { code } = (await codeRes.json()) as { code: string };
      const pairRes = await fetch(`${base}/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, name: "Phone Gate Test", kind: "viewer" }),
      });
      const { token } = (await pairRes.json()) as { token: string };

      const received: Array<{ type: string; notice?: Notice }> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/notify?token=${encodeURIComponent(token)}`);
      await new Promise<void>((resolve, reject) => {
        ws.once("error", reject);
        ws.on("message", (buf) => {
          const frame = JSON.parse(String(buf)) as { type: string; notice?: Notice };
          received.push(frame);
          if (frame.type === "hello") resolve();
        });
      });

      const emit = (notice: Notice) => {
        const sinks = (relay.assistant as unknown as { sinks: Set<(n: Notice) => void> }).sinks;
        for (const fn of sinks) fn(notice);
      };

      // 1. Inside 20s startup silence: suppressed on /v1/notify.
      emit({ ...doneNotice, id: "n-early", ts: fakeNow });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(received.filter((f) => f.type === "notice").length, 0);

      // 2. Past 20s startup silence: delivered!
      fakeNow += PUSH_GATE_STARTUP_SILENCE_MS;
      emit({ ...doneNotice, id: "n-pass-1", ts: fakeNow });
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(
        received.filter((f) => f.type === "notice").map((f) => f.notice?.id),
        ["n-pass-1"],
      );

      // 3. Repeat completion within 60s cooldown: suppressed!
      fakeNow += 15_000;
      emit({ ...doneNotice, id: "n-cooldown-drop", ts: fakeNow });
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(
        received.filter((f) => f.type === "notice").map((f) => f.notice?.id),
        ["n-pass-1"],
      );

      // 4. Past 60s cooldown: delivered!
      fakeNow += PUSH_GATE_COMPLETION_COOLDOWN_MS;
      emit({ ...doneNotice, id: "n-pass-2", ts: fakeNow });
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(
        received.filter((f) => f.type === "notice").map((f) => f.notice?.id),
        ["n-pass-1", "n-pass-2"],
      );

      ws.close();
    } finally {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
