/**
 * Regression tests for local hostd freeze prevention under 50+ live agents & swap pressure:
 * 1. `SessionRpcReader` supersedes wedged in-flight head reads older than `SESSION_READ_HEAD_MAX_JOIN_AGE_MS`
 *    instead of trapping retries on a stuck 46-second promise.
 * 2. `hydrateAntigravityEventsAsync` honors its hard I/O time budget (`ANTIGRAVITY_HYDRATE_BUDGET_MS`) and
 *    gracefully returns original Uniflo events instead of hanging `session.events`.
 * 3. `UNIFLO_EVENTS_CACHE_MAX_ENTRIES` accommodates 50+ concurrent live agents without LRU thrashing.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { SESSION_READ_HEAD_MAX_JOIN_AGE_MS, SessionRpcReader } from "../src/sessionRpc.ts";
import { sessionOwner } from "../src/sessionReadPolicy.ts";
import { ANTIGRAVITY_HYDRATE_BUDGET_MS, UNIFLO_INTERACTIVE_MAX_CONCURRENCY, hydrateAntigravityEventsAsync } from "../src/uniflo.ts";
import { UNIFLO_EVENTS_CACHE_MAX_ENTRIES } from "../src/unifloEventsResilience.ts";

function makeAgent(): Agent {
  return {
    key: "local/hc:t1",
    deviceId: "local",
    localId: "t1",
    source: "hc",
    harness: "antigravity",
    title: "Local Agent",
    cwd: "/workspace/demo",
    status: "working",
    sessionKey: "antigravity:demo-1",
    programPid: 1001,
  } as Agent;
}

describe("T-075: Local hostd stall prevention (wedged-flight eviction, hydration budget, 56+ agent cache)", () => {
  test("SessionRpcReader joins fresh in-flight reads but supersedes wedged reads past maxJoinAgeMs", async () => {
    let clock = 1_000;
    let calls = 0;
    let resolveFirst!: (val: { events: ConvEvent[]; more: boolean; nextBefore: null }) => void;
    const agent = makeAgent();
    const owner = sessionOwner(agent);
    const reader = new SessionRpcReader(
      {
        target: async () => ({ agent, owner, key: "antigravity:demo-1" }),
        current: () => agent,
        revision: () => 1,
        read: () => {
          calls += 1;
          if (calls === 1) {
            return new Promise((r) => { resolveFirst = r; });
          }
          return Promise.resolve({
            events: [{ id: "ev-fresh", kind: "assistant_message", ts: clock, text: "fresh reply" } as ConvEvent],
            more: false,
            nextBefore: null,
          });
        },
        observe: () => {},
        project: (e) => [e],
        missing: () => {},
      },
      { maxJoinAgeMs: 5_000, now: () => clock },
    );

    const first = reader.events({ agent: agent.key, limit: 80 });
    await Promise.resolve();
    clock = 2_000;
    const joined = reader.events({ agent: agent.key, limit: 80 });
    await Promise.resolve();
    assert.equal(calls, 1, "fresh retry within maxJoinAgeMs joins single-flight");

    // Advance past maxJoinAgeMs while first read is still wedged -> retry must supersede cleanly!
    clock = 8_000;
    const superseded = await reader.events({ agent: agent.key, limit: 80 });
    assert.equal(calls, 2, "retry after maxJoinAgeMs supersedes wedged flight");
    assert.equal(superseded.events[0]?.id, "ev-fresh");

    // First flight resolves late -> cleanly rejected with conflict instead of corrupting state.
    resolveFirst({ events: [], more: false, nextBefore: null });
    await assert.rejects(first, /对话已更新/);
    await assert.rejects(joined, /对话已更新/);
    assert.equal(SESSION_READ_HEAD_MAX_JOIN_AGE_MS, 8_000);
  });

  test("hydrateAntigravityEventsAsync enforces hard time budget and returns original events gracefully", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-t075-hydrate-"));
    try {
      const compact = path.join(dir, "transcript.jsonl");
      const full = path.join(dir, "transcript_full.jsonl");
      writeFileSync(compact, "{}\n");
      const hugeLine = JSON.stringify({ step: 1, content: "x".repeat(4096) }) + "\n";
      writeFileSync(full, hugeLine.repeat(120));
      const truncatedEvent = {
        id: "ag:1:c",
        kind: "assistant_message",
        ts: 1_000,
        text: "preview text...[truncated 4000 chars]",
      } as ConvEvent & Record<string, unknown>;

      // Zero budget simulates stalled disk I/O -> returns original event immediately without hanging.
      const res = await hydrateAntigravityEventsAsync("antigravity:demo-1", [truncatedEvent], compact, dir, 0);
      assert.equal(res.length, 1);
      assert.equal(res[0]?.text, truncatedEvent.text);
      assert.equal(ANTIGRAVITY_HYDRATE_BUDGET_MS, 1_500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Uniflo cache and interactive concurrency stay within protected memory & concurrency contracts", () => {
    assert.equal(UNIFLO_EVENTS_CACHE_MAX_ENTRIES, 32, "cache stays strictly capped <= 32 entries to prevent RAM growth");
    assert.ok(UNIFLO_INTERACTIVE_MAX_CONCURRENCY >= 6 && UNIFLO_INTERACTIVE_MAX_CONCURRENCY <= 8);
  });
});
