import assert from "node:assert/strict";
import { test } from "node:test";
import { createLatestFrameQueue, previewFps } from "../src/lib/previewFrames.ts";

test("a delayed decoder paints progress during a burst, coalesces backlog and releases late bitmaps", async () => {
  const gates: Array<() => void> = [];
  const drawn: number[] = [];
  const closed: number[] = [];
  let active = 0;
  const queue = createLatestFrameQueue(
    async (n: number) => {
      assert.equal(++active, 1);
      await new Promise<void>((resolve) => gates.push(resolve));
      active--;
      if (n === 3) throw Error("corrupt image");
      return { close: () => closed.push(n) };
    },
    (n) => drawn.push(n),
  );
  const drain = async () => {
    gates.shift()!();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  queue.push(1);
  queue.push(2);
  queue.push(3);
  await drain();
  assert.deepEqual(drawn, [1]);
  for (let n = 4; n <= 100_000; n++) queue.push(n);
  await drain();
  await drain();
  assert.deepEqual(drawn, [1, 100_000]);
  queue.push(100_001);
  queue.push(100_002);
  queue.stop();
  await drain();
  assert.deepEqual(closed, [100_001]);
  assert.equal(active, 0);
  assert.equal(gates.length, 0);
});

test("only the local active preview requests the desktop cadence", () => {
  assert.equal(previewFps("same", "same"), 60);
  assert.equal(previewFps("other", "same"), 15);
  assert.equal(previewFps("same", null), 15);
  assert.equal(previewFps(undefined, undefined), 15);
});

import { readFileSync } from "node:fs";
test("read-only space does not advertise control on the chip, desktop or mobile", () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  const pip = read("../src/components/SessionPortalPiP.tsx");
  assert.match(pip, /放大预览 · 只读/);
  assert.match(pip, /aria-label=\{expandLabel\}/);
  assert.match(read("../src/components/PortalViewerModal.tsx"), /!readOnlySpace && shortcutOpen/);
  assert.match(read("../../mobile/src/components/MobilePortalModal.tsx"), /!readOnlySpace &&/);
});
