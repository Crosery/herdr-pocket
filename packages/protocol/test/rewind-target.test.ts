import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRewindReplayPrompt, captureRewindTarget, extractRewindTurns, lockedRewindSelection,
  restoreComposerDraftWithRewind, rewindSelection, type ConvEvent,
} from "../src/index.ts";

const owner = { key: "desk/a", deviceId: "desk", harness: "codex", sessionKey: "s1", programPid: 13, isShell: false };
const yesterday = "    old()\n    line2()\n";
const messages: ConvEvent[] = [
  { id: "old", kind: "user_message", ts: 123, session: "s1", text: yesterday },
  { id: "new", kind: "user_message", ts: 124, session: "s1", text: "new" },
];
const turns = extractRewindTurns(messages);

test("an explicit rewind never falls back after truncation or clearing, even under a matching filter", () => {
  for (const data of [turns.slice(1), []]) {
    for (const query of ["", "new"]) {
      const view = rewindSelection(data, query, "old");
      assert.equal(view.selected, null);
      assert.equal(view.noMatch, true);
      assert.equal(buildRewindReplayPrompt(data, "old", true), "");
    }
  }
});

test("original indentation, trailing newline and unfinished draft survive local and replay restoration", () => {
  const draft = "    if ready:\n        return 7\n";
  const source = buildRewindReplayPrompt(turns, "old");
  assert.equal(source, yesterday);
  assert.equal(restoreComposerDraftWithRewind(draft, source), yesterday + "\n\n" + draft);
  assert.equal(restoreComposerDraftWithRewind(source, source), source);
  assert.equal(restoreComposerDraftWithRewind("/rewind", source), source);
});

test("a pin belongs to one host / terminal process / session / clear boundary and unchanged message", () => {
  const target = captureRewindTarget(owner, turns, "old");
  const verify = (a = owner, list = turns) => lockedRewindSelection(target, a, list, rewindSelection(list, "", target.eventId));
  assert.equal(verify().selected?.eventId, "old");
  for (const mismatch of [{ key: "desk/b" }, { deviceId: "other" }, { sessionKey: "s2" }, { programPid: 14 },
    { sessionClearedAt: 250 }, { harness: "other" }, { exitedToShell: true }]) {
    const blocked = verify({ ...owner, ...mismatch });
    assert.equal(blocked.selected, null);
    assert.ok(blocked.reason);
  }
  for (const changed of [{ ts: 200 }, { text: "changed" }, { eventId: "another" }]) {
    assert.equal(verify(owner, [{ ...turns[0]!, ...changed }, turns[1]!]).selected, null);
  }
  assert.equal(verify(owner, [...turns, { ...turns[1]!, eventId: "later" }]).stepsBack, 3);
});

test("guard freezes choices, rejects repeat actions and ignores a late completion in another instance", async () => {
  const { createRewindGuard } = await import("../src/index.ts");
  const guard = createRewindGuard();
  const pin = captureRewindTarget(owner, turns, "old");
  const review = (agent = owner, current = turns) => guard.review(true, pin, agent, guard.turns(current),
    rewindSelection(guard.turns(current), "", pin.eventId));
  assert.equal(review().selected?.eventId, "old");
  assert.equal(guard.begin(pin, turns), true);
  assert.equal(guard.begin(pin, turns), false);
  assert.equal(guard.ready(pin), false);
  assert.equal(review(owner, turns.slice(1)).selected?.eventId, "old");
  assert.equal(guard.accepts(pin), true);
  assert.equal(review({ ...owner, sessionKey: "new" }).selected, null);
  assert.equal(guard.accepts(pin), false);
  assert.equal(guard.finish(pin), true);
  assert.equal(review().selected, null);
  assert.equal(guard.begin(pin, turns), false);
  const explicit = captureRewindTarget(owner, turns, "new");
  guard.review(true, explicit, owner, turns, rewindSelection(turns, "", explicit.eventId));
  assert.equal(guard.begin(explicit, turns), true);
  guard.drop();
  assert.equal(guard.accepts(explicit), false);
});

test("native undo cannot approximate a different turn for a one-step or bounded harness", async () => {
  const { rewindUndoBlocked } = await import("../src/index.ts");
  assert.equal(rewindUndoBlocked(2, 0, true), undefined);
  assert.match(rewindUndoBlocked(2, 0, false)!, /最近/);
  assert.match(rewindUndoBlocked(52, 1, true)!, /50/);
  assert.equal(rewindUndoBlocked(52, 2, true), undefined);
  assert.equal(rewindUndoBlocked(2, 1, false), undefined);
});
