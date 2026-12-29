import assert from "node:assert/strict";
import test from "node:test";
import { MobileActionChainProbe, type MobileDecisionNote } from "../src/lib/mobileActionChainProbe.ts";

test("changing the decision draft invalidates a pending success, failure and timeout retry", async () => {
  const runner = new MobileActionChainProbe();
  const notes: MobileDecisionNote[] = [];
  const publish = (note: MobileDecisionNote) => notes.push(note);
  const success = { ok: true, provider: "openai_json", latencyMs: 0 } as const;
  for (const outcome of [success, { ...success, ok: false, quickTimeout: true as const }, new Error("cancelled")]) {
    const old = runner.run(async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    }, true, publish);
    runner.discard();
    await old;
  }
  assert.deepEqual(notes, []);
  const first = runner.run(async () => success, true, publish);
  const current = runner.run(async () => ({ ...success, model: "demo-vision" }), false, publish);
  await Promise.all([current, first]);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!.text, /demo-vision/);
  assert.equal(notes[0]!.inherited, false);
});
