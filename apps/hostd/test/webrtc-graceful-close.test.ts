import assert from 'node:assert/strict';
import test from 'node:test';
import { WebRtcDirectServer } from '../src/webrtc.ts';
import { WEBRTC_RPC_CHANNEL } from '@herdr-pocket/protocol';
import type { RTCDataChannel, RTCPeerConnection } from 'werift';

// werift emits `closing` synchronously BEFORE sending its stream reset. If the
// peer connection is disposed at that point the browser only sees a timeout.
function channel() {
  const listeners = new Set<(state: string) => void>();
  const dc = {
    readyState: 'open', label: WEBRTC_RPC_CHANNEL,
    stateChanged: { subscribe(fn: (state: string) => void) {
      listeners.add(fn);
      return { unSubscribe() { listeners.delete(fn); } };
    } },
    emit(state: string) { dc.readyState = state; for (const fn of listeners) fn(state); },
    close() { dc.emit('closing'); },
  };
  return { dc: dc as unknown as RTCDataChannel, emit: dc.emit, listeners };
}

test('host initiated shutdown leaves SCTP available for the control stream reset only until closed', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { dc, emit, listeners } = channel();
  let closed = 0;
  const pc = { close: async () => { closed++; } } as unknown as RTCPeerConnection;
  const server = Object.create(WebRtcDirectServer.prototype) as WebRtcDirectServer;
  server['draining'] = new Set();
  server['drainControlChannel'](pc, dc);
  assert.equal(dc.readyState, 'closing');
  assert.equal(closed, 0);
  emit('closed');
  assert.equal(closed, 1);
  assert.equal(listeners.size, 0);
  assert.equal(server['draining'].size, 0);
  t.mock.timers.runAll();
  assert.equal(closed, 1);
});

test('unacknowledged channel resets are bounded and stop drains every transport exactly once', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const server = new WebRtcDirectServer({} as ConstructorParameters<typeof WebRtcDirectServer>[0]);
  let closed = 0;
  const pc = { close: async () => { closed++; } } as unknown as RTCPeerConnection;
  const first = channel();
  server['drainControlChannel'](pc, first.dc);
  t.mock.timers.tick(1_000);
  assert.equal(closed, 1);
  assert.equal(first.listeners.size, 0);
  for (let i = 0; i < 512; i++) server['drainControlChannel'](pc, channel().dc);
  assert.ok(server['draining'].size <= 8);
  server.stop();
  assert.equal(closed, 513);
  assert.equal(server['draining'].size, 0);
  t.mock.timers.tick(1_000);
  assert.equal(closed, 513);
});
