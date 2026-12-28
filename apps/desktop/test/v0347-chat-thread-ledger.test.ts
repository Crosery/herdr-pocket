import { test } from "node:test";
import assert from "node:assert/strict";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, mergeConvEvents, createBufferedEventMerger } from "../src/lib/chatFold.ts";
import { reconcileOutgoingGated } from "../src/lib/chatQueueLogic.ts";
import { advanceChatThread, advanceSendKeys, seedChatThread, segmentThread, type ChatThread } from "../src/lib/chatThreadLedger.ts";
import type { OutgoingSend } from "../src/lib/chatQueue.ts";

const session = "thread";
const base = { session, id: "answer", pos: "1", ts: 1 };
const part = (text: string, partial = true): ConvEvent => ({ ...base, kind: "assistant_message", text, partial });

test("a page landing after live fallback only retires unconfirmed cache rows, even with an empty page", () => {
  const stale: ConvEvent = { ...part("stale", false), id: "unconfirmed" };
  const seen: ConvEvent = { ...part("seen", false), id: "confirmed" };
  const fresh = part("new reply");
  let state = seedChatThread(session, [stale, seen]);
  const commit = (batch: ConvEvent[], options?: { replace?: boolean }) => {
    state = advanceChatThread(state, session, batch, options?.replace ? "page" : "merge");
  };
  const merger = createBufferedEventMerger(commit);
  try {
    merger.onStreamEvent(seen);
    merger.onStreamEvent(fresh);
    merger.onInitialReady();
    assert.equal(state.events.length, 3);
    merger.onInitialPage([], { replace: true, sessionKey: session });
    assert.deepEqual(new Set(state.events), new Set([fresh, seen]));
    assert.equal(advanceChatThread(state, session, [part("new")], "page"), state);
    assert.deepEqual(advanceChatThread(state, "another", [], "page").events, []);
    // Explicit reset / truncate is not a soft page, even on key reuse.
    assert.deepEqual(advanceChatThread({ sessionKey: session, events: [] }, session, []).events, []);
  } finally { merger.dispose(); }
});

test("partial prefixes cannot roll back a longer answer or reopen a finalized answer in any batch order", () => {
  const chain = [part("a"), part("abc"), part("abcd"), part("final", false)];
  const stale = { ...part("a"), ts: base.ts + 1 };
  for (let k = 0; k < chain.length; k++) {
    const updates = chain.slice(0, k + 1);
    for (const x of updates) for (const y of updates) {
      const current = chain[k]!;
      assert.deepEqual(mergeConvEvents([], [x, current, y]), [current]);
      for (const mode of ["page", "older", "merge"] as const) {
        const state: ChatThread = { sessionKey: session, events: [current] };
        assert.equal(advanceChatThread(state, session, [x, y], mode), state);
        if (k) assert.equal(advanceChatThread(state, session, [stale], mode), state);
      }
    }
  }
  // Authoritative final replacements and corrections must still be possible.
  assert.deepEqual(mergeConvEvents([part("uncommitted")], [part("ok", false)]), [part("ok", false)]);
});

test("an echo receives its optimistic key in commit order, not by matching repeated text or timestamps", () => {
  const message: ConvEvent = { ...base, kind: "user_message", text: "again" };
  const history = [message, { ...part("ready", false), pos: "2", id: "ready", ts: 2 }];
  const old = foldConvEvents(history);
  const send: OutgoingSend = {
    id: "local", agentKey: "agent", deviceId: "host", state: "sent", text: message.text, ts: 3,
    attachments: [], attachedCount: 0, attachedNames: [], baselineRowIds: [old[0]!.id], baselinePos: 2,
  };
  const before = reconcileOutgoingGated([send], old, "working", send.ts);
  const initial = advanceSendKeys(null, session, old, before.matchedRowIdx);
  const optimistic = segmentThread(old, before, [], 0, initial).at(-1)!;
  assert.equal(optimistic.kind, "outgoing");
  const rows = foldConvEvents([...history, { ...message, ts: send.ts, pos: "3", id: "echo" }]);
  const after = reconcileOutgoingGated([send], rows, "working", send.ts);
  assert.deepEqual(after.matchedIds, [send.id]);
  const keys = advanceSendKeys(initial, session, rows, after.matchedRowIdx);
  assert.equal(keys.byRow.size, 1);
  assert.equal(initial.byRow.size, 0);
  const receipt = segmentThread(rows, after, [], 0, keys).at(-1)!;
  assert.equal(receipt.kind, "receipt");
  assert.equal(receipt.row.id, "echo");
  assert.equal(receipt.sendKey, optimistic.send.id);
  assert.deepEqual(advanceSendKeys(keys, session, rows).byRow, keys.byRow);
  assert.equal(advanceSendKeys(keys, session, old).byRow.size, 0);
  assert.equal(advanceSendKeys(keys, "other", rows).byRow.size, 0);
  assert.equal(advanceSendKeys(keys, session, rows, new Map([["other", 2]])).byRow.get("echo"), send.id);
});
