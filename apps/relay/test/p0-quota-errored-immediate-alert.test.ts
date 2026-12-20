import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, Notice } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";

function makeHarness(opts?: { llmFail?: boolean; llmText?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "hp-p0-assistant-quota-"));
  const store = new Store(join(dir, "relay.db"));
  let currentAgents: Agent[] = [];
  const emitted: Notice[] = [];
  const host: AssistantHost = {
    devices: () => [{ id: "d1", name: "Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }],
    agents: () => currentAgents,
    call: async () => ({} as any),
    toViewers: () => {},
    log: () => {},
  };
  const llm = {
    async complete() {
      if (opts?.llmFail) {
        throw new Error("HTTP 429 quota exhausted");
      }
      return {
        text: opts?.llmText ?? "VERDICT: failed\nSAY: Google AI Ultra 额度已耗尽，将于 Dec 25 at 11:25 AM 重置。",
        toolCalls: [],
        stopReason: "end_turn" as const,
      };
    },
  };
  let fakeNow = 1_765_000_000_000;
  const assistant = new Assistant({
    store,
    host,
    llm: llm as any,
    now: () => fakeNow,
    // Keep normal thresholds high (45s minTurnMs, 4s blockedDelayMs) to prove errored bypasses them!
    minTurnMs: 45_000,
    blockedDelayMs: 4_000,
    doneDelayMs: 10_000,
    noticeGapMs: 0,
  });
  assistant.onNotice((item) => emitted.push(item));
  return {
    assistant,
    emitted,
    setAgents(next: Agent[]) {
      currentAgents = next;
    },
    advance(ms: number) {
      fakeNow += ms;
    },
    cleanup() {
      assistant.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("P0 Bug A5.1: Assistant immediate notification on errored / quota exhaustion bypassing <45s and blockedDelayMs", () => {
  test("worthLooking bypasses <45s minTurnMs and <180s deskTurnMs when agent.errored or quota note is present", () => {
    const h = makeHarness();
    try {
      const baseAgent: Agent = {
        key: "d1/hc:t5bt",
        deviceId: "d1",
        source: "hc",
        localId: "t5bt",
        harness: "antigravity",
        title: "Taproom",
        status: "idle",
        isShell: false,
        updatedAt: 1_765_000_000_000,
      };
      // Normal short 2s idle turn -> false (filtered by minTurnMs/deskTurnMs)
      assert.equal((h.assistant as any).worthLooking(baseAgent, 1_765_000_002_000, 2_000), false);
      // Errored short 2s turn -> MUST return true immediately!
      assert.equal(
        (h.assistant as any).worthLooking(
          { ...baseAgent, errored: true, statusNote: "Google AI Ultra 额度已耗尽 · 重置：Dec 25 at 11:25 AM" },
          1_765_000_002_000,
          2_000,
        ),
        true,
      );
      // Quota statusNote even without errored flag -> MUST return true!
      assert.equal(
        (h.assistant as any).worthLooking(
          { ...baseAgent, statusNote: "HTTP 429 rate limit exceeded" },
          1_765_000_002_000,
          1_000,
        ),
        true,
      );
    } finally {
      h.cleanup();
    }
  });

  test("onAgents fires immediate alert (0ms delay, bypassing 4000ms blockedDelayMs) and still alerts with statusNote when LLM wake-up fails on quota", async () => {
    const h = makeHarness({ llmFail: true });
    try {
      const workingAgent: Agent = {
        key: "d1/hc:t5bt",
        deviceId: "d1",
        source: "hc",
        localId: "t5bt",
        harness: "antigravity",
        title: "Taproom",
        status: "working",
        isShell: false,
        updatedAt: 1_765_000_000_000,
      };
      h.setAgents([workingAgent]);
      h.assistant.onAgents("d1", [workingAgent]);

      // Only 2 seconds later (<45s minTurnMs), hits Google AI Ultra quota limit!
      h.advance(2_000);
      const quotaErroredAgent: Agent = {
        ...workingAgent,
        status: "blocked",
        errored: true,
        statusNote: "Google AI Ultra 额度已耗尽 · 重置：Dec 25 at 11:25 AM",
        updatedAt: 1_765_000_002_000,
      };
      h.setAgents([quotaErroredAgent]);
      h.assistant.onAgents("d1", [quotaErroredAgent]);

      // Must arrive well BEFORE the 4000ms blockedDelayMs!
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(h.emitted.length, 1, "errored quota agent must emit immediate notification without waiting 4s");
      assert.equal(h.emitted[0]!.verdict, "failed");
      assert.match(h.emitted[0]!.body ?? "", /Google AI Ultra 额度已耗尽/);
      assert.match(h.emitted[0]!.body ?? "", /Dec 25 at 11:25 AM/);
    } finally {
      h.cleanup();
    }
  });

  test("onBlocked never suppresses an explicit agent.errored alert even if LLM returns skip", async () => {
    const h = makeHarness({ llmText: "VERDICT: skip\nSAY: 没事" });
    try {
      const workingAgent: Agent = {
        key: "d1/hc:t2",
        deviceId: "d1",
        source: "hc",
        localId: "t2",
        harness: "claude-code",
        title: "Backend",
        status: "working",
        isShell: false,
        updatedAt: 1_765_000_000_000,
      };
      h.setAgents([workingAgent]);
      h.assistant.onAgents("d1", [workingAgent]);

      h.advance(1_500);
      const erroredAgent: Agent = {
        ...workingAgent,
        status: "blocked",
        errored: true,
        statusNote: "Claude 额度已耗尽 · 重置：3pm (Asia/Shanghai)",
        updatedAt: 1_765_000_001_500,
      };
      h.setAgents([erroredAgent]);
      h.assistant.onAgents("d1", [erroredAgent]);

      await new Promise((r) => setTimeout(r, 120));
      assert.equal(h.emitted.length, 1, "LLM skip must never suppress an errored/quota alert");
      assert.equal(h.emitted[0]!.verdict, "failed");
      assert.match(h.emitted[0]!.body ?? "", /Claude 额度已耗尽/);
    } finally {
      h.cleanup();
    }
  });

  test("P1-2: onStopped never swallows becameErrored && (done|idle) when LLM returns skip and never degrades to stopped on LLM failure", async () => {
    // Case A: LLM returns `VERDICT: skip` when agent transitions to errored + idle
    {
      const h = makeHarness({ llmText: "VERDICT: skip\nSAY: 没事" });
      try {
        const idleAgent: Agent = {
          key: "d1/hc:t3",
          deviceId: "d1",
          source: "hc",
          localId: "t3",
          harness: "antigravity",
          title: "Billing",
          status: "idle",
          isShell: false,
          updatedAt: 1_765_000_000_000,
        };
        h.setAgents([idleAgent]);
        h.assistant.onAgents("d1", [idleAgent]);

        h.advance(1_200);
        const erroredIdle: Agent = {
          ...idleAgent,
          status: "idle",
          errored: true,
          statusNote: "Google AI Ultra 额度已耗尽 · 重置：Dec 25 at 11:25 AM",
          updatedAt: 1_765_000_001_200,
        };
        h.setAgents([erroredIdle]);
        h.assistant.onAgents("d1", [erroredIdle]);

        await new Promise((r) => setTimeout(r, 120));
        assert.equal(h.emitted.length, 1, "onStopped must not swallow becameErrored && idle when LLM returns skip");
        assert.equal(h.emitted[0]!.verdict, "failed");
        assert.match(h.emitted[0]!.body ?? "", /Google AI Ultra 额度已耗尽/);
        assert.match(h.emitted[0]!.body ?? "", /Dec 25 at 11:25 AM/);
      } finally {
        h.cleanup();
      }
    }

    // Case B: LLM fails/throws when agent transitions to errored + done -> must preserve verdict="failed" and statusNote (NOT "stopped" / "停了。")
    {
      const h = makeHarness({ llmFail: true });
      try {
        const workingAgent: Agent = {
          key: "d1/hc:t4",
          deviceId: "d1",
          source: "hc",
          localId: "t4",
          harness: "codex",
          title: "Router",
          status: "working",
          isShell: false,
          updatedAt: 1_765_000_000_000,
        };
        h.setAgents([workingAgent]);
        h.assistant.onAgents("d1", [workingAgent]);

        h.advance(1_500);
        const erroredDone: Agent = {
          ...workingAgent,
          status: "done",
          errored: true,
          statusNote: "Codex 额度已耗尽 · 重置：18:00 UTC",
          updatedAt: 1_765_000_001_500,
        };
        h.setAgents([erroredDone]);
        h.assistant.onAgents("d1", [erroredDone]);

        await new Promise((r) => setTimeout(r, 120));
        assert.equal(h.emitted.length, 1, "onStopped must emit failed alert immediately on errored + done even when LLM fails");
        assert.equal(h.emitted[0]!.verdict, "failed");
        assert.match(h.emitted[0]!.body ?? "", /Codex 额度已耗尽/);
        assert.match(h.emitted[0]!.body ?? "", /18:00 UTC/);
      } finally {
        h.cleanup();
      }
    }
  });
});
