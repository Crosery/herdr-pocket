import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { mockApi, DEMO_URL } from '../src/lib/mock.ts';
import { settingsStore } from '../src/lib/store.ts';
import {
  resetPortalClientStateForTest, subscribePortalFrames, subscribePortalFrameDirect,
} from '../src/lib/portalClient.ts';
import { PORTAL_LIVE_STREAM_RPC_GRACE_MS } from '../src/lib/portalStageResilience.ts';

const portalId = 'still';
const host = 'viewer-test';
const image = (seq: number) => ({ kind: 'portal_frame', portalId, seq, width: 8, height: 8,
  mime: 'image/png', data: 'AQ==', at: seq });
const heartbeat = (lastSentSeq?: number) => ({ kind: 'portal_heartbeat', idle: true, portalId, lastSentSeq, at: 1 });

function start(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.UTC(2026, 0, 1) });
  const previous = settingsStore.get().server;
  settingsStore.set({ server: DEMO_URL });
  resetPortalClientStateForTest();
  const listeners = new Set<(event: unknown) => void>();
  const received: number[] = [];
  const releases: Array<(res: {frame: ReturnType<typeof image> | null}) => void> = [];
  t.mock.method(mockApi, 'subscribe', (_host: string, _stream: string, _params: unknown, event: (ev: unknown) => void, state: (s: unknown) => void) => {
    listeners.add(event);
    state({kind: 'live'});
    return () => listeners.delete(event);
  });
  t.mock.method(mockApi, 'call', async (_host: string, method: string) => {
    if (method === 'portal.frame') return new Promise(resolve => releases.push(resolve));
    assert.equal(method, 'portal.input');
    return {ok: true};
  });
  const off = subscribePortalFrameDirect(host, portalId, f => received.push(f.seq));
  const subscribe = () => {
    const stop = subscribePortalFrames(host, portalId);
    t.after(stop);
    return stop;
  };
  t.after(() => { off(); resetPortalClientStateForTest(); settingsStore.set({server: previous}); });
  return { subscribe, received, releases, push: (e: unknown) => { for (const emit of listeners) emit(e); } };
}

test('coalesced first-frame fallback survives the requesting viewer closing and never sends the frame twice', async t => {
  const f = start(t);
  const stop = f.subscribe();
  f.subscribe();
  t.mock.timers.tick(500);
  assert.equal(f.releases.length, 0);
  t.mock.timers.tick(PORTAL_LIVE_STREAM_RPC_GRACE_MS);
  assert.equal(f.releases.length, 1);
  stop();
  f.releases[0]!({ frame: image(1) });
  await settle();
  assert.deepEqual(f.received, [1]);
  f.push(heartbeat(1));
  t.mock.timers.tick(500);
  assert.equal(f.releases.length, 1);
});

test('a missing final image recovers once, legacy heartbeats do nothing, late captures cannot redraw older frames', async t => {
  const f = start(t);
  const stop = f.subscribe();
  f.push(image(1));
  for (let i = 0; i < 64; i++) {
    f.push(heartbeat());
    f.push(heartbeat(1));
    f.push({ ...heartbeat(2), idle: false });
    t.mock.timers.tick(400);
  }
  assert.equal(f.releases.length, 0);
  for (let i = 0; i < 1024; i++) f.push(heartbeat(2));
  assert.equal(f.releases.length, 1);
  f.releases[0]!({ frame: image(2) });
  await settle();
  f.push(heartbeat(2));
  assert.equal(f.releases.length, 1);
  f.push(heartbeat(3));
  f.push(image(4));
  f.releases[1]!({ frame: image(3) });
  await settle();
  f.push(image(2));
  f.push(heartbeat(5));
  stop();
  f.releases[2]!({ frame: image(5) });
  await settle();
  t.mock.timers.tick(30_000);
  assert.deepEqual(f.received, [1, 2, 4]);
  assert.equal(f.releases.length, 3);
});
