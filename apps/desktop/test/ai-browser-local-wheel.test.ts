import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createLocalWheelQueue, wheelPixels } from '../src/lib/browserUx.ts';

test('local wheel input starts without a display tick and is bounded under RPC backpressure', async () => {
  const queue = createLocalWheelQueue();
  const sent: number[][] = [];
  const acks: Array<() => void> = [];
  const send = (i: { nx: number; deltaX: number; deltaY: number }) => {
    sent.push([i.nx, i.deltaX, i.deltaY]);
    return new Promise<void>((resolve) => acks.push(resolve));
  };
  const push = (nx: number) => queue.push({ type: 'wheel', nx, ny: 0.5, deltaX: -0.25, deltaY: 0.5 }, send);
  push(0);
  assert.equal(sent.length, 1);
  push(0.25);
  for (let i = 1; i <= 8192; i++) push(i / 8192);
  assert.equal(sent.length, 2);
  acks.shift()!();
  await nextTurn();
  assert.deepEqual(sent, [[0, -0.25, 0.5], [0.25, -0.25, 0.5], [1, -2048, 4096]]);
  push(0.75);
  queue.clear();
  acks.forEach((ack) => ack());
  await nextTurn();
  assert.equal(sent.length, 3, 'no wheel leaks into the next tab');
});

test('wheel pixel, line and page deltas preserve sign and fractional motion', () => {
  assert.deepEqual(wheelPixels(-0.125, 0.25, 0, 18, 900, 700), [-0.125, 0.25]);
  assert.deepEqual(wheelPixels(-0.125, 0.25, 1, 18, 900, 700), [-2.25, 4.5]);
  assert.deepEqual(wheelPixels(-0.5, 1, 2, 18, 900, 700), [-450, 700]);
});
