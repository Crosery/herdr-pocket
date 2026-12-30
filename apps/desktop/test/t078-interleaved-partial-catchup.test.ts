import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SessionStreamCursorTracker, planClientSessionCatchup } from "../src/lib/sessionSyncRouting.ts";

describe("t078 desktop interleaved partial catchup", () => {
  it("pins reconnect anchor to earliest open partial and delivers interleaved final upgrades across distinct and same pos", () => {
    for (const samePos of [false, true]) {
      const tracker = new SessionStreamCursorTracker(() => 1_000);
      const progress = { id: "codex:A-1", pos: "1", ts: 10, session: "codex:A", partial: true };
      const anchor = { id: "codex:A-2", pos: samePos ? "1" : "2", ts: 11, session: "codex:A" };
      tracker.observe("sub1", { kind: "session", event: progress });
      tracker.observe("sub1", { kind: "session", event: anchor });

      const subParams = tracker.buildSubscribeParams("sub1", { agent: "dev/hc:a" }, true) as {
        afterId?: string;
        afterPos?: string;
        pendingPartialIds?: string[];
      };
      assert.equal(subParams.afterId, "codex:A-1");
      assert.equal(subParams.afterPos, "1");
      assert.deepEqual(subParams.pendingPartialIds, ["codex:A-1"]);

      const finalA = { ...progress, partial: false };
      const followup = { id: "codex:A-3", pos: "3", ts: 12, session: "codex:A" };
      const plan = planClientSessionCatchup(
        tracker.get("sub1"),
        { sessionKey: "codex:A", events: [finalA, anchor, followup], more: false, nextBefore: null },
        "codex:A",
      );
      assert.equal(plan.mode, "delta");
      if (plan.mode === "delta") {
        assert.deepEqual(plan.events.map((e) => e.id), ["codex:A-1", "codex:A-3"]);
      }

      // Once final arrives, open partial clears and reconnect advances to tail anchor.
      tracker.observe("sub1", { kind: "session", event: finalA });
      const settledParams = tracker.buildSubscribeParams("sub1", { agent: "dev/hc:a" }, true) as {
        afterId?: string;
        pendingPartialIds?: string[];
      };
      assert.equal(settledParams.afterId, samePos ? "codex:A-1" : "codex:A-2");
      assert.equal(settledParams.pendingPartialIds, undefined);
    }
  });
});
