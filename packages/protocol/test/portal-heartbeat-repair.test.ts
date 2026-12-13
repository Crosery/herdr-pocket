import assert from 'node:assert/strict';
import test from 'node:test';
import { PortalFrameProgress } from '../src/index.ts';

test('idle heartbeats only repair a proven gap and stop as soon as the latest frame arrives', () => {
  const progress = new PortalFrameProgress();
  assert.equal(progress.accept(1), true);
  for (const seq of [undefined, NaN, 0, -1, Infinity, 1, 1.5]) assert.equal(progress.requestRepair(seq), false);
  assert.equal(progress.requestRepair(2), true);
  assert.equal(progress.accept(2), true);
  for (let i = 0; i < 2048; i++) assert.equal(progress.requestRepair(2), false);
  assert.equal(progress.accept(1), false);
  assert.equal(progress.accept(2), false);
  assert.equal(progress.accept(3), true);
});

test('repeated missed repairs are bounded by frame ID and independent of wall time', t => {
  const progress = new PortalFrameProgress();
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2030, 0, 1) });
  progress.accept(11);
  for (const next of [12, 13, 14]) {
    let requests = 0;
    for (let i = 0; i < 4096; i++) {
      t.mock.timers.tick(365 * 86400 * 1000);
      if (progress.requestRepair(next)) requests++;
      assert.equal(progress.requestRepair(next - 1), false);
    }
    assert.equal(requests, 3);
  }
  assert.equal(progress.accept(15), true);
  assert.equal(progress.requestRepair(14), false);
});
