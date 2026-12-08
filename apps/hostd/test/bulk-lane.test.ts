import assert from "node:assert/strict";
import test from "node:test";
import { BulkLane } from "../src/bulkLane.ts";

test("blocked bulk response cannot block heartbeat and overflow closes exactly once", async () => {
  let failures = 0,
    sends = 0,
    unblock!: () => void;
  const gate = new Promise<void>((r) => (unblock = r)),
    lane = new BulkLane(100, () => failures++);
  for (let n = 0; n < 100; n++)
    lane.push(
      ["test"],
      1,
      () => sends++,
      async () => {
        await gate;
        return true;
      },
    );
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(lane.bytes, 100);
  assert.equal(sends, 0);
  for (let n = 0; n < 10000; n++)
    lane.push(
      ["excess"],
      1,
      () => sends++,
      async () => true,
    );
  unblock();
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(failures, 1);
  assert.equal(sends, 0);
});
test("healthy bulk peers preserve packet and response ordering while yielding to I/O", async () => {
  const output: string[] = [],
    lane = new BulkLane(10000, () => assert.fail("unexpected close"));
  const items = Array.from({ length: 1000 }, (_, i) => String(i));
  for (const item of items)
    lane.push(
      [item],
      1,
      (x) => output.push(x),
      async () => true,
    );
  await new Promise<void>((r) => setImmediate(r));
  assert.ok(output.length < items.length);
  while (lane.bytes) await new Promise<void>((r) => setImmediate(r));
  assert.deepEqual(output, items);
});
