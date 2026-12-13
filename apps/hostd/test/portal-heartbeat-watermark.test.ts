import assert from 'node:assert/strict';
import test from 'node:test';
import { PortalManager } from '../src/portal/index.ts';

test('a quiet portal reports the actual last sent sequence, including a final lost image, and cancels on unsubscribe', t => {
  t.mock.timers.enable({ apis: ['Date','setInterval','setTimeout'], now: Date.UTC(2026,0,1) });
  const mgr = Object.create(PortalManager.prototype) as PortalManager;
  Object.assign(mgr, {
    items: new Map([['view', { id: 'view', kind: 'browser' }]]), streamWatchers: new Map(),
    stopEgoPage() {}, syncBestBrowserScreencastConfig() {}, ensureWindowDeltaWatcher() {}, attachBrowserToWatcher() {}, resolveBrowserSession() { return { getLatestFrame: () => ({seq: 999}) }; },
  });
  const frames: number[] = [];
  const off = mgr.subscribe('sub', { portalId: 'view' }, ev => {
    if (ev.kind === 'portal_heartbeat') frames.push(ev.lastSentSeq!);
  });
  t.mock.timers.tick(1000);
  assert.deepEqual(frames, []);
  const watcher = mgr['streamWatchers'].get('sub')!;
  for (const seq of [1, 4]) {
    mgr['sendFrameToWatcher'](watcher, { seq, portalId: 'view', data: 'AQ==', mime: 'image/jpeg', width: 1, height: 1, at: Date.now() }, false);
    t.mock.timers.tick(1000);
    assert.equal(frames.at(-1), seq);
  }
  off();
  const count = frames.length;
  t.mock.timers.tick(100_000);
  assert.equal(frames.length, count);
});

test('changing the active browser tab keeps frame numbers advancing and rejects in-flight old-page captures', async () => {
  const mgr = Object.create(PortalManager.prototype) as PortalManager;
  const frame = (seq: number) => ({ portalId: 'internal', seq, width: 100, height: 100, data: 'AQ==', mime: 'image/jpeg', at: 1 });
  const a = { captureOnce: async () => frame(87) }, b = { captureOnce: async () => frame(1) };
  let current = a;
  Object.assign(mgr, {
    items: new Map([['view', { id: 'view', kind: 'browser', aiBrowserSpaceId: 'space' }]]),
    syncItemStreamError() {}, resolveBrowserSession: () => current,
  });
  const first = (await mgr.captureFrame('view')).frame!;
  const pending = mgr.captureFrame('view');
  current = b;
  assert.equal((await pending).frame, null);
  const next = (await mgr.captureFrame('view')).frame!;
  assert.ok(next.seq > first.seq);
  assert.equal((await mgr.captureFrame('view')).frame?.seq, next.seq);
  current = a;
  assert.ok((await mgr.captureFrame('view')).frame!.seq > next.seq);
});

test('a final image broadcast outside the screencast updates the same per-viewer watermark', () => {
  const mgr = Object.create(PortalManager.prototype) as PortalManager;
  const delivered: number[] = [];
  const watcher = { portalId: 'view', lastSentSeq: 1, sentAtBySeq: new Map(), send(ev: {seq:number}) { delivered.push(ev.seq); } };
  Object.assign(mgr, { deps: {onPortalEvent() {}}, streamWatchers: new Map([['viewer',watcher]]) });
  const publish = (seq: number) => mgr['emitPortalFrame']({ id: 'view' } as never, {
    seq, portalId:'view', data:'AQ==', mime:'image/png', width:1, height:1, at:seq,
  });
  publish(7);
  publish(5);
  assert.equal(watcher.lastSentSeq, 7);
  assert.deepEqual(delivered, [7]);
});
