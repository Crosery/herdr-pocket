import assert from "node:assert/strict";
import test from "node:test";
import {
  isPortalAudioNonce, PORTAL_AUDIO_BYTES, PORTAL_AUDIO_ENCODING, PORTAL_AUDIO_FRAMES, PORTAL_AUDIO_RATE,
  type PortalAudioEvent, type PortalAudioRequest,
} from "@herdr-pocket/protocol";
import { createPortalAudioOutput, portalAudioNonce, stopNavigatingPortalAudio } from "../src/lib/portalAudio.ts";

type Runtime = Parameters<typeof createPortalAudioOutput>[0];
type Snapshot = ReturnType<Runtime["read"]>;
type Owner = Parameters<ReturnType<typeof createPortalAudioOutput>["start"]>[0];
const owner: Owner = {
  viewer: "viewer", server: "https://pocket.example.com",
  item: {
    kind: "browser", audio: PORTAL_AUDIO_ENCODING, id: "page", hostId: "source", agentKey: "source/session",
    createdAt: 0, canInteract: true, url: "http://localhost/demo",
  },
};
function initial(): Snapshot {
  return {
    ...owner,
    visible: true, reachable: true,
    host: { kind: "host", id: owner.item.hostId, online: true },
    agent: { key: owner.item.agentKey!, deviceId: owner.item.hostId },
  };
}

// A signed boundary probe, not a recording. Use the actual base64 wire path.
function pcm(samples: number[] = []) {
  const bytes = new Uint8Array(PORTAL_AUDIO_BYTES);
  const view = new DataView(bytes.buffer);
  samples.forEach((n, i) => view.setInt16(i * Int16Array.BYTES_PER_ELEMENT, n, true));
  return btoa(String.fromCharCode(...bytes));
}

function fake(options: { suspended?: boolean; synchronousState?: string } = {}) {
  const reports: string[] = [];
  const subscriptions: {
    to: string; kind: string; request: PortalAudioRequest; event: (event: unknown) => void; state: (state: unknown) => void;
  }[] = [];
  const sources: { startAt?: number; stopped: boolean; disconnected: boolean }[] = [];
  const buffers: { channels: number; rate: number; samples: Float32Array }[] = [];
  const timers = new Set<() => void>();
  const watchers = new Set<() => void>();
  const count = { contexts: 0, closed: 0, off: 0 };
  let resolveResume: (() => void) | undefined;
  let snapshot = initial();
  const output = createPortalAudioOutput({
    read: () => snapshot,
    observe: check => {
      watchers.add(check);
      return () => { watchers.delete(check); };
    },
    deadline: fn => {
      timers.add(fn);
      return () => { timers.delete(fn); };
    },
    nonce: () => portalAudioNonce(crypto),
    context: () => {
      count.contexts++;
      const ctx = {
        currentTime: 0, state: options.suspended ? "suspended" : "running", destination: {},
        close: async () => { count.closed++; },
        resume: () => new Promise<void>(resolve => { resolveResume = () => { ctx.state = "running"; resolve(); }; }),
        createBuffer(channels: number, length: number, rate: number) {
          const samples = new Float32Array(length);
          buffers.push({ channels, rate, samples });
          return { getChannelData: () => samples };
        },
        createBufferSource() {
          const node = {
            startAt: undefined as number | undefined, stopped: false, disconnected: false,
            connect() {}, start(t: number) { node.startAt = t; },
            stop() { node.stopped = true; }, disconnect() { node.disconnected = true; },
          };
          sources.push(node);
          return node;
        },
      };
      return ctx as unknown as AudioContext;
    },
    subscribe: (to, kind, request, event, state) => {
      subscriptions.push({ to, kind, request, event, state });
      if (options.synchronousState) state({ kind: options.synchronousState });
      return () => { count.off++; };
    },
    report: value => { reports.push(value); },
  });
  return {
    output, count, reports, subscriptions, sources, buffers, timers, watchers,
    change(patch: Partial<Snapshot>) {
      snapshot = { ...initial(), ...patch };
      for (const fn of watchers) fn();
    },
    resume: () => resolveResume?.(),
    emit(seq: number, state: PortalAudioEvent["state"], payload: Record<string, unknown> = {}) {
      const sub = subscriptions.at(-1)!;
      sub.event({
        kind: "portal_audio", portalId: sub.request.portalId, audioNonce: sub.request.audioNonce, state, seq, ...payload,
      });
    },
  };
}

const invalid: Partial<Snapshot>[] = [
  { item: undefined }, { item: { ...owner.item, audio: undefined } }, { item: { ...owner.item, kind: "window" } },
  { item: { ...owner.item, id: "other" } }, { item: { ...owner.item, hostId: "other" } },
  { item: { ...owner.item, agentKey: undefined } }, { item: { ...owner.item, agentKey: "other" } },
  { item: { ...owner.item, url: "http://localhost/next" } }, { item: { ...owner.item, canInteract: false } },
  { item: { ...owner.item, streamError: "closed" } }, { item: { ...owner.item, createdAt: 1 } },
  { agent: undefined }, { agent: { key: owner.item.agentKey!, deviceId: "moved" } },
  { host: { id: owner.item.hostId, kind: "viewer", online: true } },
  { host: { id: owner.item.hostId, kind: "host", online: false } },
  { viewer: "other" }, { server: "https://other.example.com" }, { visible: false }, { reachable: false },
];

test("没有手动开始或来源、页面和权限不一致时，不创建输出、不订阅", () => {
  for (const patch of invalid) {
    const f = fake();
    assert.equal(f.count.contexts, 0);
    f.change(patch);
    f.output.start(owner);
    assert.equal(f.count.contexts, 0);
    assert.equal(f.subscriptions.length, 0);
  }
  const f = fake();
  const unowned = { ...owner, item: { ...owner.item, agentKey: undefined } };
  f.change({ item: unowned.item, agent: undefined });
  f.output.start(unowned);
  assert.equal(f.subscriptions.length, 1);
  assert.equal(f.subscriptions[0]!.request.agent, undefined);
  f.output.stop();
});

test("一个手势一条独立音轨；只解码已授权、本页、当前 nonce 的有序 PCM16 小端单声道", () => {
  const f = fake();
  f.output.start(owner);
  f.output.start(owner);
  assert.equal(f.count.contexts, 1);
  assert.equal(f.subscriptions.length, 1);
  const { to, kind, request } = f.subscriptions[0]!;
  assert.deepEqual([to, kind, request.portalId, request.agent, request.audioOnly],
    [owner.item.hostId, "portal", owner.item.id, owner.item.agentKey, true]);
  assert.ok(isPortalAudioNonce(request.audioNonce));
  f.emit(1, "pcm", { pcm: pcm(), portalId: "other" });
  f.emit(1, "pcm", { pcm: pcm(), audioNonce: crypto.randomUUID() });
  f.emit(1, "pcm", { pcm: "invalid" });
  assert.equal(f.buffers.length, 0);
  f.emit(1, "pcm", { pcm: pcm() });
  assert.equal(f.reports.at(-1), "quiet");
  assert.ok(!f.reports.includes("receiving"));
  f.emit(2, "pcm", { pcm: pcm([-32768, 16384, 32767]) });
  f.emit(2, "pcm", { pcm: pcm() });
  f.emit(1, "seeking");
  assert.equal(f.reports.at(-1), "receiving");
  assert.equal(f.buffers.length, 2);
  const { samples, channels, rate } = f.buffers[1]!;
  assert.deepEqual([channels, samples.length, rate], [1, PORTAL_AUDIO_FRAMES, PORTAL_AUDIO_RATE]);
  assert.deepEqual(Array.from(samples.slice(0, 3)), [-1, 0.5, 32767 / 32768]);
  assert.equal(f.sources[1]!.startAt, f.sources[0]!.startAt! + PORTAL_AUDIO_FRAMES / PORTAL_AUDIO_RATE);
  f.output.stop();
  assert.ok(f.sources.every(node => node.stopped && node.disconnected));
  assert.deepEqual(f.count, { contexts: 1, closed: 1, off: 1 });
});

test("突发和丢包舍弃旧队列；暂停、等待、拖动立即清空，终止后不再收包", () => {
  const f = fake();
  f.output.start(owner);
  const frame = pcm([1]);
  const packetsPerSecond = Math.ceil(PORTAL_AUDIO_RATE / PORTAL_AUDIO_FRAMES);
  let seq = 0;
  for (; seq < packetsPerSecond; seq++) f.emit(seq + 1, "pcm", { pcm: frame });
  assert.ok(f.sources.filter(n => !n.stopped).length <= 3);
  const previous = f.sources.slice();
  seq += 2;
  f.emit(seq, "pcm", { pcm: frame });
  assert.ok(previous.every(node => node.stopped));
  for (const state of ["paused", "seeking", "waiting"] as const) {
    f.emit(++seq, state);
    assert.ok(f.sources.every(n => n.stopped && n.disconnected));
    assert.equal(f.output.listening, true);
    f.emit(++seq, "pcm", { pcm: frame });
  }
  f.emit(++seq, "ended");
  const before = f.buffers.length;
  f.emit(++seq, "pcm", { pcm: frame });
  assert.equal(f.buffers.length, before);
  assert.equal(f.output.listening, false);
  assert.equal(f.watchers.size + f.timers.size, 0);
});

test("切页、关闭、离线、账号切换即停，原状态恢复和旧回调都不会重新收听", () => {
  for (const patch of invalid) {
    const f = fake();
    f.output.start(owner);
    f.emit(1, "pcm", { pcm: pcm([1]) });
    f.change(patch);
    f.change({});
    assert.deepEqual(f.count, { contexts: 1, closed: 1, off: 1 });
    assert.ok(f.sources[0]?.stopped);
    assert.ok(!f.output.listening);
    const previous = f.subscriptions[0]!;
    f.output.start(owner);
    assert.notEqual(previous.request.audioNonce, f.subscriptions[1]!.request.audioNonce);
    previous.state({ kind: "stale" });
    previous.event({ kind: "portal_audio", portalId: owner.item.id, audioNonce: previous.request.audioNonce,
      seq: 2, state: "pcm", pcm: pcm([1]) });
    assert.equal(f.buffers.length, 1);
    assert.equal(f.output.listening, true);
    stopNavigatingPortalAudio(owner.item);
    assert.equal(f.output.listening, false);
  }
});

test("拒绝、忙、断开、失败、同步回调和首包超时均释放资源，不自动重连", () => {
  for (const kind of ["error", "stale"]) {
    const f = fake({ synchronousState: kind });
    f.output.start(owner);
    assert.deepEqual(f.count, { contexts: 1, closed: 1, off: 1 });
    assert.equal(f.output.listening, false);
  }
  for (const status of ["denied", "busy", "changed", "unsupported", "interrupted", "ended"] as const) {
    const f = fake();
    f.output.start(owner);
    f.emit(1, status);
    assert.equal(f.reports.at(-1), status);
    assert.equal(f.watchers.size + f.timers.size, 0);
    assert.deepEqual(f.count, { contexts: 1, closed: 1, off: 1 });
  }
  const silent = fake();
  silent.output.start(owner);
  silent.subscriptions[0]!.state({ kind: "live" });
  for (const fire of silent.timers) fire();
  assert.equal(silent.reports.at(-1), "timeout");
  assert.equal(silent.output.listening, false);
  assert.equal(silent.count.off, 1);
});

test("输出尚未就绪时停止，迟来的 resume 不会再订阅；缺 randomUUID 可用安全随机字节", async () => {
  const f = fake({ suspended: true });
  f.output.start(owner);
  f.output.stop();
  f.resume();
  await Promise.resolve();
  assert.equal(f.count.closed, 1);
  assert.equal(f.subscriptions.length, 0);
  const random = { getRandomValues: (bytes: Uint8Array) => crypto.getRandomValues(bytes) } as Crypto;
  assert.ok(isPortalAudioNonce(portalAudioNonce(random)));
});

test("等待、暂停和定位中只允许本次订阅的新心跳续期，半开超时仍关闭", () => {
  for (const status of ["waiting", "paused", "seeking"] as const) {
    const f = fake();
    f.output.start(owner);
    f.emit(1, status);
    assert.equal(f.timers.size, 1);
    const old = [...f.timers][0]!;
    f.emit(1, status);
    f.emit(2, status, { audioNonce: crypto.randomUUID() });
    assert.ok(f.timers.has(old));
    f.emit(2, status);
    assert.equal(f.timers.size, 1);
    assert.ok(!f.timers.has(old));
    for (const fire of f.timers) fire();
    assert.equal(f.reports.at(-1), "timeout");
    assert.equal(f.output.listening, false);
    assert.deepEqual(f.count, { contexts: 1, closed: 1, off: 1 });
  }
});

test("点击后同对象原地换页也会停止；同名异机关闭消息不会误杀当前会话", () => {
  const f = fake();
  const mutable = { ...owner.item };
  f.change({ item: mutable });
  f.output.start({ ...owner, item: mutable });
  mutable.url = "http://localhost/next";
  f.change({ item: mutable });
  assert.ok(!f.output.listening);
  f.change({});
  f.output.start(owner);
  const { event } = f.subscriptions.at(-1)!;
  const close = { kind: "portal_event", action: "closed", item: owner.item };
  event({ ...close, item: { ...owner.item, hostId: "other" } });
  assert.ok(f.output.listening);
  event(close);
  assert.ok(!f.output.listening);
  assert.deepEqual(f.count, { contexts: 2, closed: 2, off: 2 });
});
