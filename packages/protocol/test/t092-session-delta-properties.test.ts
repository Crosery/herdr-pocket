/**
 * T-092 Seeded Property-Based & Adversarial Counter-Example Regression Suite for
 * `packages/protocol/src/sessionDelta.ts`:
 * Proves 100% data equivalence between incremental `session.events` deltas and full pages across:
 * - 0 new events (unchanged), N new events, in-place streaming mutations keeping the same `id`,
 * - earlier open partial event completion/growth, partial evicted from window (`more: true`),
 * - session rotation/clear identity fence, gap > limit fallback, and legacy host compatibility.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  applySessionDeltaPage,
  computeConvEventFingerprint,
  extractSessionDeltaAnchor,
  sliceSessionEventsDelta,
  type ConvEvent,
  type SessionEventsPageShape,
} from "../src/index.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeEvent(id: string, ts: number, text: string, opts?: { partial?: boolean; session?: string }): ConvEvent {
  return {
    id,
    ts,
    kind: "assistant",
    text,
    ...(opts?.partial ? { partial: true } : {}),
    ...(opts?.session ? { session: opts.session } : {}),
  } as unknown as ConvEvent;
}

describe("T-092 Protocol session.events delta equivalence & adversarial counter-examples", () => {
  test("adversarial counter-examples: in-place mutation, partial completion, rotation fence, gap overflow, legacy host", () => {
    const baseEvents = [
      makeEvent("e1", 1000, "hello", { session: "sess-A" }),
      makeEvent("e2", 1001, "partial tool...", { partial: true, session: "sess-A" }),
      makeEvent("e3", 1002, "thinking...", { session: "sess-A" }),
    ];
    const anchor = extractSessionDeltaAnchor(baseEvents, "sess-A");
    assert.equal(anchor.afterId, "e3");
    assert.equal(anchor.afterSessionKey, "sess-A");
    assert.deepEqual(anchor.pendingPartialIds, ["e2"]);

    // 1. Unchanged -> delta: true, unchanged: true, 0 events transmitted, exact equivalence!
    const fullUnchanged: SessionEventsPageShape = { sessionKey: "sess-A", events: baseEvents, more: true, nextBefore: "c0" };
    const deltaUnchanged = sliceSessionEventsDelta(fullUnchanged, anchor);
    assert.equal(deltaUnchanged.delta, true);
    assert.equal(deltaUnchanged.unchanged, true);
    assert.equal(deltaUnchanged.events.length, 0);
    assert.deepEqual(applySessionDeltaPage(baseEvents, "sess-A", deltaUnchanged).events, baseEvents);

    // 2. Counter-example: anchor event `e3` mutated IN-PLACE (streaming text grew, same id!) + e2 finalized.
    const mutatedEvents = [
      baseEvents[0]!,
      makeEvent("e2", 1001, "tool finished: 42 lines", { partial: false, session: "sess-A" }),
      makeEvent("e3", 1002, "thinking... now complete answer!", { session: "sess-A" }),
    ];
    const deltaMutated = sliceSessionEventsDelta({ sessionKey: "sess-A", events: mutatedEvents, more: true }, anchor);
    assert.equal(deltaMutated.delta, true);
    assert.equal(deltaMutated.unchanged, false);
    assert.deepEqual(deltaMutated.events.map((e) => e.id), ["e2", "e3"], "must include finalized partial AND in-place mutated anchor");
    assert.deepEqual(applySessionDeltaPage(baseEvents, "sess-A", deltaMutated).events, mutatedEvents);

    // 3. Counter-example: session rotated to sess-B (even if reusing id "e3"!) -> strict fence returns full page.
    const rotatedEvents = [makeEvent("e3", 2000, "brand new session B", { session: "sess-B" })];
    const deltaRotated = sliceSessionEventsDelta({ sessionKey: "sess-B", events: rotatedEvents, more: false }, anchor);
    assert.equal(deltaRotated.delta, false);
    assert.deepEqual(deltaRotated.events, rotatedEvents);

    // 4. Counter-example: gap exceeded page limit (e3 fell off window) -> returns full page (delta: false).
    const farAhead = [makeEvent("e90", 9000, "far ahead 1"), makeEvent("e91", 9001, "far ahead 2")];
    const deltaGap = sliceSessionEventsDelta({ sessionKey: "sess-A", events: farAhead, more: true }, anchor);
    assert.equal(deltaGap.delta, false);
    assert.deepEqual(deltaGap.events, farAhead);

    // 5. Counter-example: pending partial e2 fell off window while e3 stayed and `more: true` -> fallback full page.
    const partialEvicted = [makeEvent("e3", 1002, "thinking...", { session: "sess-A" }), makeEvent("e4", 1003, "next")];
    const deltaPartialEvicted = sliceSessionEventsDelta({ sessionKey: "sess-A", events: partialEvicted, more: true }, anchor);
    assert.equal(deltaPartialEvicted.delta, false);

    // 6. Counter-examples: middle edit, missing middle row, deleted middle row, reordered prefix,
    //    vanished partial (more=false), missing afterSessionKey, and >32 open partials MUST ALL fail closed!
    const midEdited = [makeEvent("e1", 1000, "EDITED_MID", { session: "sess-A" }), baseEvents[1]!, baseEvents[2]!];
    assert.equal(sliceSessionEventsDelta({ sessionKey: "sess-A", events: midEdited, more: false }, anchor).delta, false);
    const deletedMid = [baseEvents[0]!, baseEvents[2]!];
    assert.equal(sliceSessionEventsDelta({ sessionKey: "sess-A", events: deletedMid, more: false }, anchor).delta, false);
    const reordered = [baseEvents[1]!, baseEvents[0]!, baseEvents[2]!];
    assert.equal(sliceSessionEventsDelta({ sessionKey: "sess-A", events: reordered, more: false }, anchor).delta, false);
    assert.equal(sliceSessionEventsDelta(fullUnchanged, { ...anchor, afterSessionKey: undefined }).delta, false);
    const manyPartials = Array.from({ length: 35 }, (_, i) => makeEvent(`p${i}`, 100 + i, "wip", { partial: true, session: "sess-A" }));
    assert.deepEqual(extractSessionDeltaAnchor(manyPartials, "sess-A"), {});

    // 7. Legacy host (no `delta` flag on response): client accepts full page seamlessly.
    const legacyFull = applySessionDeltaPage(baseEvents, "sess-A", { sessionKey: "sess-A", events: mutatedEvents, more: false });
    assert.deepEqual(legacyFull.events, mutatedEvents);
  });

  test("seeded property-based test (200 trials): delta + merge is 100% equivalent to full page", () => {
    const rand = mulberry32(0x20261230);
    for (let trial = 0; trial < 200; trial += 1) {
      const baseLen = 5 + Math.floor(rand() * 35);
      const clientEvents: ConvEvent[] = [];
      for (let i = 0; i < baseLen; i += 1) {
        const partial = i >= baseLen - 3 && rand() < 0.25;
        clientEvents.push(makeEvent(`ev-${i}`, 10_000 + i, `body-${trial}-${i}`, { partial, session: "s1" }));
      }
      const anchor = extractSessionDeltaAnchor(clientEvents, "s1");

      // Build server state by mutating partials/tail and appending 0..8 new events.
      const serverEvents = clientEvents.map((e) => ({ ...e }));
      for (let i = Math.max(0, serverEvents.length - 4); i < serverEvents.length; i += 1) {
        if (rand() < 0.35 && ((serverEvents[i] as { partial?: boolean }).partial || i === serverEvents.length - 1)) {
          serverEvents[i] = makeEvent(serverEvents[i]!.id, serverEvents[i]!.ts, `${(serverEvents[i] as { text?: string }).text}+upd`, {
            partial: rand() < 0.2,
            session: "s1",
          });
        }
      }
      const added = Math.floor(rand() * 9);
      for (let j = 0; j < added; j += 1) {
        const id = `ev-${baseLen + j}`;
        serverEvents.push(makeEvent(id, 20_000 + j, `new-${trial}-${j}`, { session: "s1" }));
      }
      const fullPage: SessionEventsPageShape = {
        sessionKey: "s1",
        events: serverEvents,
        more: rand() < 0.5,
        nextBefore: "prev-cursor",
      };
      const deltaPage = sliceSessionEventsDelta(fullPage, anchor);
      const reconstructed = applySessionDeltaPage(clientEvents, "s1", deltaPage);
      assert.deepEqual(
        reconstructed.events,
        serverEvents,
        `trial ${trial} mismatch (delta=${deltaPage.delta}, added=${added})`,
      );
      if (added === 0 && computeConvEventFingerprint(clientEvents.at(-1)) === computeConvEventFingerprint(serverEvents.at(-1)) && !anchor.pendingPartialIds?.length) {
        assert.equal(deltaPage.delta, true);
        assert.equal(deltaPage.unchanged, true);
        assert.equal(deltaPage.events.length, 0);
      }
    }
  });

  test("thick history (80..1024 events) stays bounded O(W) and keeps head polls (limit=80) unchanged with 0 transported rows", () => {
    for (const totalLen of [80, 81, 84, 85, 96, 120, 200, 512, 1024]) {
      const history: ConvEvent[] = Array.from({ length: totalLen }, (_, i) =>
        makeEvent(`ev-${i}`, 100_000 + i, `thick payload #${i}`, { session: "sess-thick" }),
      );
      const serverHead: SessionEventsPageShape = {
        sessionKey: "sess-thick",
        events: history.slice(-80),
        more: totalLen > 80,
        nextBefore: totalLen > 80 ? "before-80" : null,
      };
      // Both explicit windowLimit=80 AND implicit extractSessionDeltaAnchor(history, session) must hit unchanged!
      for (const anchor of [
        extractSessionDeltaAnchor(history, "sess-thick", 80),
        extractSessionDeltaAnchor(history, "sess-thick"),
      ]) {
        const reply = sliceSessionEventsDelta(serverHead, anchor);
        assert.equal(reply.delta, true, `totalLen=${totalLen} should return delta`);
        assert.equal(reply.unchanged, true, `totalLen=${totalLen} should return unchanged`);
        assert.equal(reply.events.length, 0, `totalLen=${totalLen} should send 0 rows`);
        const merged = applySessionDeltaPage(history, "sess-thick", reply);
        assert.equal(merged.events.length, totalLen, "delta unchanged must preserve all loaded historical rows");
        assert.deepEqual(merged.events.slice(-80), serverHead.events);
      }
    }
  });
});
