import assert from 'node:assert/strict';
import { setImmediate as drain } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { DirectLink } from '../src/lib/direct.ts';
import { localHostIdStore } from '../src/lib/fonts.ts';
import { startRelayLink, stopRelayLink, subscribeStream, webrtcStallBackoffMs } from '../src/lib/relay.ts';
import { settingsStore } from '../src/lib/store.ts';

// Exercise SocketClient through its public API. Only the sockets and time are fake.
async function fixture(t: TestContext, hosts: string[]) {
  const clock = t.mock.timers;
  clock.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.UTC(2026, 0, 1) });
  const offers: string[] = [];
  const active = new Map<string, Set<string>>();
  const disconnect = new Map<string, (stall?: boolean) => void>();
  const denied = new Set<string>();
  let socket!: Socket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    onmessage?: (ev: { data: string }) => void;
    constructor() { socket = this; }
    receive(f: unknown) { this.onmessage?.({ data: JSON.stringify(f) }); }
    send(raw: string) {
      const f = JSON.parse(raw);
      if (f.type === 'ping') queueMicrotask(() => this.receive({ type: 'pong', t: f.t }));
      if (f.type !== 'rpc') return;
      if (f.method === 'direct.offer') offers.push(f.to);
      const deniedOffer = f.method === 'direct.offer' && denied.has(f.to);
      queueMicrotask(() => this.receive({ type: 'rpc_result', id: f.id, ...(deniedOffer
        ? { error: { code: 'forbidden', message: 'denied' } } : { result: { addrs: [], spaces: [] } }) }));
    }
    close() { this.readyState = 3; }
  }
  const savedWs = globalThis.WebSocket;
  const oldNotifications = settingsStore.get().notifications;
  const previousLocal = localHostIdStore.get();
  settingsStore.set({ notifications: false });
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [], state: {} }));
  t.mock.method(DirectLink, 'open', async (to: string, _offer: unknown, handlers: { onClose(l: unknown): void }) => {
    const streams = new Set<string>();
    active.set(to, streams);
    const link = {
      to, open: true, linkKind: 'webrtc-p2p', transportKind: 'webrtc', wasEvictedForStall: false,
      canHostStream: () => true, getRttMs: () => 2, runBurstHealthProbe: async () => ({ ok: true }),
      subscribe: (id: string) => !!streams.add(id), unsubscribe: (id: string) => streams.delete(id),
      close() { link.open = false; handlers.onClose(link); },
    };
    disconnect.set(to, (stall = false) => { link.wasEvictedForStall = stall; link.close(); });
    return link;
  });
  t.after(() => {
    stopRelayLink();
    globalThis.WebSocket = savedWs;
    settingsStore.set({ notifications: oldNotifications });
    localHostIdStore.set(previousLocal);
  });
  startRelayLink('http://pocket.example.com', 'fixture');
  socket.onopen?.();
  socket.receive({ type: 'welcome', serverVersion: '0.0.1' });
  const device = (id: string, online = true) => ({ id, online, kind: 'host', name: id, platform: 'linux' });
  socket.receive({ type: 'snapshot', devices: hosts.map(id => device(id)), agents: [] });
  await drain();
  const advance = async (ms: number) => { clock.tick(ms); await drain(); };
  return { offers, active, disconnect, denied, advance, offline: (id: string) => socket.receive({ type: 'device', device: device(id, false) }) };
}

test('an idle online host recovers both subscriptions without focus, new frames or a device refresh', async t => {
  const { offers, active, disconnect, advance } = await fixture(t, ['remote']);
  const off = Array.from({ length: 2048 }, (_, i) => subscribeStream('remote', i % 2 ? 'portal' : 'terminal', {}, () => {}));
  assert.equal(active.get('remote')?.size, off.length);
  disconnect.get('remote')!();
  assert.equal(active.get('remote')?.size, 0);
  await advance(2_999);
  assert.deepEqual(offers, ['remote']);
  await advance(2_001);
  assert.deepEqual(offers, ['remote', 'remote']);
  assert.equal(active.get('remote')?.size, off.length);
  await advance(5_000);
  assert.equal(offers.length, 2, 'no redial with an open link');
  disconnect.get('remote')!();
  for (const stop of off) stop();
  await advance(5_000);
  assert.equal(offers.length, 2, 'cancelled streams do not cause probes');
});

test('watchdog respects failed health probes, explicit denial, local identity and offline presence', async t => {
  const { offers, disconnect, denied, advance, offline } = await fixture(t, ['stalled', 'offline', 'local', 'denied', 'idle']);
  for (const id of ['stalled', 'offline', 'local', 'denied']) subscribeStream(id, 'terminal', {}, () => {});
  localHostIdStore.set('local');
  denied.add('denied');
  for (const [id, drop] of disconnect) drop(id === 'stalled');
  offline('offline');
  offers.length = 0;
  for (let elapsed = 5_000; elapsed < webrtcStallBackoffMs(1); elapsed += 5_000) await advance(5_000);
  assert.deepEqual(offers, ['denied']);
  await advance(5_000);
  assert.deepEqual(offers, ['denied', 'stalled']);
});

test('a simultaneous disconnect storm drains four subscribed hosts per tick with no duplicate offers', async t => {
  const hosts = Array.from({ length: 40 }, (_, i) => `host-${i}`);
  const { offers, disconnect, advance, active } = await fixture(t, hosts);
  for (const id of hosts) {
    for (let i = 0; i < 32; i++) subscribeStream(id, 'portal', {}, () => {});
    disconnect.get(id)!();
  }
  offers.length = 0;
  for (let i = 1; i <= hosts.length / 4; i++) {
    await advance(5_000);
    assert.equal(offers.length, i * 4);
  }
  assert.equal(new Set(offers).size, hosts.length);
  assert.ok(hosts.every(id => active.get(id)?.size === 32));
});
