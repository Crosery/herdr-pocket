import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { CdpSession } from '../src/portal/cdpBrowser.ts';

test('continuous wheel input overlaps a slow CDP acknowledgement with bounded, lossless coalescing', async (t) => {
  const page = new CdpSession('wheel', 'target', 'about:blank');
  t.after(() => page.close());
  const calls: number[][] = [];
  const pending: Array<() => void> = [];
  page.wheelAt = async (_x, _y, dx, dy) => {
    calls.push([dx, dy]);
    return new Promise<void>((resolve) => pending.push(resolve));
  };
  const wheel = () => page.dispatchInput({ type: 'wheel', nx: 0.4, ny: 0.6, deltaX: -0.125, deltaY: 0.25 });
  await wheel();
  await wheel();
  assert.equal(calls.length, 1);
  await nextTurn();
  assert.equal(calls.length, 2, 'a subsequent turn must not wait on a previous wheel round trip');
  for (let i = 0; i < 16_384; i++) {
    await wheel();
    if (i % 256 === 0) await nextTurn();
  }
  assert.equal(calls.length, 2);
  pending.pop()!();
  await nextTurn();
  assert.deepEqual(calls, [[-0.125, 0.25], [-0.125, 0.25], [-2048, 4096]]);
  await wheel();
  page.close();
  pending.forEach((ack) => ack());
  await nextTurn();
  assert.equal(calls.length, 3, 'no trailing input after close');
});
