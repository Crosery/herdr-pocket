import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MobileSessionCatchupTracker } from "../src/lib/sessionSyncHelpers.ts";

describe("t078 mobile interleaved partial catchup", () => {
  it("tracks open partials across interleaved anchors, renames cleanly, and delivers final upgrades", () => {
    for (const samePos of [false, true]) {
      const tracker = new MobileSessionCatchupTracker();
      const progress = { id: "codex:A-1", pos: "1", ts: 10, session: "codex:A", partial: true };
      const anchor = { id: "codex:A-2", pos: samePos ? "1" : "2", ts: 11, session: "codex:A" };
      tracker.observeRawEvent("s1", { kind: "session", event: progress });
      tracker.observeRawEvent("s1", { kind: "session", event: anchor });
      tracker.rename("s1", "s2");

      const subParams = tracker.buildSubscribeParams("s2", { agent: "dev/hc:a" }, true) as {
        afterId?: string;
        afterPos?: string;
        pendingPartialIds?: string[];
      };
      assert.equal(subParams.afterId, "codex:A-1");
      assert.equal(subParams.afterPos, "1");
      assert.deepEqual(subParams.pendingPartialIds, ["codex:A-1"]);

      const finalA = { ...progress, partial: false };
      const followup = { id: "codex:A-3", pos: "3", ts: 12, session: "codex:A" };
      const plan = tracker.planCatchup(
        "s2",
        { sessionKey: "codex:A", events: [finalA, anchor, followup], more: false, nextBefore: null },
        "codex:A",
      );
      assert.equal(plan.mode, "delta");
      if (plan.mode === "delta") {
        assert.deepEqual(plan.events.map((e) => e.id), ["codex:A-1", "codex:A-3"]);
      }

      tracker.observeRawEvent("s2", { kind: "session", event: finalA });
      const settledParams = tracker.buildSubscribeParams("s2", { agent: "dev/hc:a" }, true) as {
        afterId?: string;
        pendingPartialIds?: string[];
      };
      assert.equal(settledParams.afterId, samePos ? "codex:A-1" : "codex:A-2");
      assert.equal(settledParams.pendingPartialIds, undefined);
    }
  });
});
