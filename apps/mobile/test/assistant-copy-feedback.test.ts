import assert from "node:assert/strict";
import test from "node:test";
import { COPY_FEEDBACK_RESET_MS, createCopyFeedback } from "../src/lib/copyFeedback.ts";

test("only the latest successful clipboard acknowledgement in the active room is shown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let displayed: string | null = null;
  const feedback = createCopyFeedback(id => { displayed = id; });
  const active = () => true;
  const fail = () => { throw new Error("unexpected native failure"); };
  let finish!: (ok: boolean) => void;
  const old = feedback.copy("earlier", () => new Promise(resolve => { finish = resolve; }), active, fail);
  assert.equal(displayed, null);
  await feedback.copy("latest", async () => true, active, fail);
  finish(true);
  await old;
  assert.equal(displayed, "latest");
  t.mock.timers.tick(COPY_FEEDBACK_RESET_MS - 1);
  assert.equal(displayed, "latest");
  t.mock.timers.tick(1);
  assert.equal(displayed, null);
});

test("rejected writes report failure, but a switched or unmounted room stays silent", async () => {
  let failures = 0;
  const feedback = createCopyFeedback(id => assert.equal(id, null));
  const fail = () => { failures++; };
  await feedback.copy("denied", async () => false, () => true, fail);
  await feedback.copy("unavailable", async () => { throw new Error(); }, () => true, fail);
  assert.equal(failures, 2);
  let active = true;
  const switching = feedback.copy("old", async () => true, () => active, fail);
  active = false;
  await switching;
  const leaving = feedback.copy("old", async () => false, () => true, fail);
  feedback.cancel();
  await leaving;
  assert.equal(failures, 2);
});
