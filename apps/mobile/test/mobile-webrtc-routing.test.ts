import assert from "node:assert/strict";
import test from "node:test";

const nodeModule = "node:module",
  nodeTest = "node:test",
  timersModule = "node:timers/promises";
const { registerHooks } = await import(nodeModule);
const { mock } = await import(nodeTest);
const { setImmediate: flush } = await import(timersModule);
const host = "test-device";
const peers: Peer[] = [];
let mobileListener: ((s: string) => void) | undefined;
const app = {
  currentState: "active",
  addEventListener(_: string, cb: (s: string) => void) {
    mobileListener = cb;
    return {
      remove() {
        mobileListener = undefined;
      },
    };
  },
};
function change(state: string) {
  app.currentState = state;
  mobileListener?.(state);
}
type Packet = {
  type: string;
  method?: string;
  id?: string;
  to?: string;
  stream?: string;
  params?: Record<string, unknown>;
};
class Channel {
  readyState = "open";
  bufferedAmount = 0;
  writes: Packet[] = [];
  onclose?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  receive(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
  close() {
    this.readyState = "closed";
    this.onclose?.();
  }
  send(text: string) {
    const packet = JSON.parse(text);
    this.writes.push(packet);
    if (packet.type === "rpc") this.receive({ type: "rpc_result", id: packet.id, result: { text: "direct" } });
    if (packet.type === "ping") this.receive({ type: "pong", t: packet.t });
  }
}
class Peer {
  iceGatheringState = "complete";
  rpc = new Channel();
  portal = new Channel();
  closed = false;
  constructor() {
    peers.push(this);
  }
  createDataChannel(label: string) {
    return label === "hp-rpc" ? this.rpc : this.portal;
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0\r\n" };
  }
  async setLocalDescription() {}
  async setRemoteDescription(answer: { sdp: string }) {
    this.rpc.receive({ type: "welcome", device: answer.sdp });
  }
  close() {
    this.closed = true;
  }
}
let ws: Socket;
class Socket {
  static OPEN = 1;
  readyState = 1;
  writes: Packet[] = [];
  directError = "unsupported";
  waitForRtc = false;
  waiting: Packet[] = [];
  onmessage?: (ev: { data: string }) => void;
  onopen?: () => void;
  onclose?: (ev: { code: number }) => void;
  constructor(url: string) {
    if (!url.endsWith("/v1/ws")) throw Error("no LAN route");
    ws = this;
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  snapshot(ids = [host]) {
    this.receive({ type: "snapshot", agents: [], devices: ids.map((id) => ({ id, kind: "host", online: true })) });
  }
  answer(packet: Packet) {
    this.receive({ type: "rpc_result", id: packet.id, result: { type: "answer", sdp: packet.to, peerId: "peer" } });
  }
  send(text: string) {
    const p: Packet = JSON.parse(text);
    this.writes.push(p);
    if (p.method === "direct.offer") {
      this.receive({
        type: "rpc_result",
        id: p.id,
        ...(this.directError
          ? { error: { code: this.directError, message: "unavailable" } }
          : { result: { ticket: "fixture", key: "", addrs: ["192.0.2.1"], port: 1234 } }),
      });
    } else if (p.method === "webrtc.offer") {
      if (this.waitForRtc) this.waiting.push(p);
      else this.answer(p);
    } else if (p.type === "rpc") this.receive({ type: "rpc_result", id: p.id, result: { text: "relay" } });
  }
  close() {
    this.readyState = 3;
  }
}
type Event = { id: string; kind: string; data: string };
const listeners = new Set<(event: Event) => void>();
const sessions = new Map<string, Peer>();
function emit(id: string, kind: string, data = "") {
  for (const fn of listeners) fn({ id, kind, data });
}
const native = {
  addListener(name: string, fn: (event: Event) => void) {
    assert.equal(name, "onRtc");
    listeners.add(fn);
    return { remove: () => listeners.delete(fn) };
  },
  rtcOpen(id: string, urls: string[]) {
    assert.ok(urls.length > 0);
    const pc = new Peer();
    sessions.set(id, pc);
    pc.rpc.onmessage = (ev) => emit(id, "text", String(ev.data));
    pc.rpc.onclose = () => emit(id, "closed");
    emit(id, "complete");
    emit(id, "local", "v=0\r\n");
  },
  rtcAnswer(id: string, sdp: string) {
    void sessions.get(id)!.setRemoteDescription({ sdp });
  },
  rtcSend(id: string, data: string) {
    sessions.get(id)!.rpc.send(data);
    emit(id, "sent", String(new TextEncoder().encode(data).length));
  },
  rtcClose(id: string) {
    sessions.get(id)?.close();
    sessions.delete(id);
  },
};
Object.assign(globalThis, { WebSocket: Socket, fixtureNative: native, fixtureApp: app });
const mocks: Record<string, string> = {
  "react-native": "export const AppState=globalThis.fixtureApp;",
  "../../modules/pocket-native": "export const PocketNative=globalThis.fixtureNative;",
  "./store": `let live;const reset=()=>live={devices:{},agents:{},direct:{},reset};reset();
    export const useLive={getState:()=>live,setState:p=>{live={...live,...(typeof p==='function'?p(live):p)}}},useSettings={getState:()=>({})},mergeMobileTutorialStatus=()=>null;`,
  "./mock": "export const isMockServer=()=>false,mockLink=()=>{},mockApi={};",
  "./assistant": "export const loadAssistant=()=>{},onAssistantFrame=()=>{};",
  "./assistantConfig": "export const onLinkBack=()=>{};",
  "./assistantWorkspace": "export const invalidateAssistantWorkspace=()=>{};",
  "./applog": "export const applog=()=>{};",
  "./update": "export const currentVersion=()=>'',notifyReleaseAvailable=()=>{};",
};
registerHooks({
  resolve(id: string, ctx: { parentURL?: string }, next: (id: string, ctx: object) => { url: string }) {
    if (id === "@herdr-pocket/protocol")
      return next(new URL("../../../packages/protocol/src/index.ts", import.meta.url).href, ctx);
    if (ctx.parentURL?.includes("/mobile/src/lib/")) {
      if (mocks[id]) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(mocks[id]) };
      if (id.startsWith("./") && !id.endsWith(".ts")) return next(id + ".ts", ctx);
    }
    return next(id, ctx);
  },
});
const relay = await import("../src/lib/relay.ts");
function start() {
  peers.length = 0;
  app.currentState = "active";
  relay.startLink("https://pocket.example.com", "fixture");
  ws.onopen?.();
}

test("mobile promotes an active relay subscription after unsupported direct.offer, and autonomously restores a lost RTC link", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 100 });
  try {
    start();
    const events: unknown[] = [];
    const stop = relay.subscribe(host, "portal", { portalId: "p" }, (ev) => events.push(ev));
    const old = ws.writes.find((p) => p.stream === "portal")!;
    ws.snapshot();
    for (let i = 0; i < 1024; i++) relay.ensureDirectLinkNow(host);
    await flush();
    assert.equal(peers.length, 1);
    assert.equal(ws.writes.filter((p) => p.method === "direct.offer").length, 1);
    const info = relay.getDirectTransportInfo(host);
    assert.equal(info.kind, "webrtc-p2p");
    assert.equal(relay.getDirectEndpoint(host), null);
    const first = peers[0]!.rpc;
    const active = first.writes.find((p) => p.stream === "portal")!;
    assert.equal(active.params?.binaryFrames, true);
    ws.receive({ type: "stream_event", id: old.id, event: "old" });
    first.receive({ type: "stream_event", id: active.id, event: "current" });
    assert.deepEqual(events, ["current"]);
    const before = relay.getDirectTransportInfo(host).traffic;
    assert.equal(
      before.relayBytes - info.traffic.relayBytes,
      JSON.stringify({ type: "stream_event", id: old.id, event: "old" }).length,
    );
    assert.equal((await relay.call(host, "terminal.read", { agent: "fixture" })).text, "direct");
    const after = relay.getDirectTransportInfo(host).traffic;
    assert.equal(after.relayBytes, before.relayBytes);
    assert.ok(after.offRelayBytes > before.offRelayBytes);
    first.close();
    assert.equal(relay.getDirectTransportInfo(host).kind, "relay");
    assert.equal(ws.writes.filter((p) => p.stream === "portal").length, 2);
    assert.equal((await relay.call(host, "terminal.read", { agent: "fixture" })).text, "relay");
    mock.timers.tick(5000);
    await flush();
    assert.equal(peers.length, 2);
    assert.equal(relay.getDirectTransportInfo(host).kind, "webrtc-p2p");
    assert.equal(peers[1]!.rpc.writes.filter((p) => p.stream === "portal").length, 1);
    stop();
  } finally {
    relay.stopLink();
    mock.timers.reset();
  }
});

test("unreachable LAN falls through to RTC, a partial non-idempotent write is never repeated over relay", async () => {
  start();
  try {
    ws.directError = "";
    ws.snapshot();
    await flush();
    assert.equal(relay.getDirectTransportInfo(host).kind, "webrtc-p2p");
    let writes = 0;
    peers[0]!.rpc.send = () => {
      if (++writes === 2) throw Error("lost link");
    };
    const failed = await relay.call(host, "terminal.send", { agent: "fixture", text: "a".repeat(70000) }).then(
      () => false,
      (e: unknown) => e instanceof relay.RelayError && e.uncertain,
    );
    assert.equal(failed, true);
    assert.equal(writes, 2);
    assert.equal(ws.writes.filter((p) => p.method === "terminal.send").length, 0);
  } finally {
    relay.stopLink();
  }
});

test("authorization refusal does not dial another transport", async () => {
  for (const code of ["forbidden", "unauthorized"]) {
    start();
    try {
      ws.directError = code;
      ws.snapshot();
      await flush();
      relay.ensureDirectLinkNow(host);
      await flush();
      assert.equal(peers.length, 0);
      assert.equal(ws.writes.filter((p) => p.method === "direct.offer").length, 1);
    } finally {
      relay.stopLink();
    }
  }
});

test("background, revocation, removal, snapshot replacement and stop cancel late RTC answers", async () => {
  for (const action of [
    () => change("background"),
    () => ws.onclose?.({ code: 4001 }),
    () => ws.receive({ type: "device_removed", id: host }),
    () => ws.snapshot([]),
    () => relay.stopLink(),
  ]) {
    start();
    try {
      ws.waitForRtc = true;
      ws.snapshot();
      await flush();
      assert.equal(ws.waiting.length, 1);
      action();
      await flush();
      assert.equal(peers[0]!.closed, true);
      ws.answer(ws.waiting[0]!);
      await flush();
      assert.equal(relay.getDirectTransportInfo(host).isDirect, false);
      assert.equal(peers.length, 1);
      if (app.currentState === "background") {
        ws.waitForRtc = false;
        change("active");
        await flush();
        assert.equal(relay.getDirectTransportInfo(host).isDirect, true);
      }
    } finally {
      relay.stopLink();
    }
  }
});

test("a 128-host reconnect burst cannot allocate one native agent per host; teardown cancels queued work", async () => {
  start();
  try {
    ws.waitForRtc = true;
    const hosts = Array.from({ length: 128 }, (_, i) => "test-device-" + i);
    for (let i = 0; i < 16; i++) ws.snapshot(hosts);
    await flush();
    assert.ok(ws.waiting.length > 0 && ws.waiting.length <= 4);
    const count = ws.waiting.length;
    relay.stopLink();
    await flush();
    assert.equal(listeners.size, 0);
    assert.equal(sessions.size, 0);
    assert.equal(peers.length, count);
    assert.ok(peers.every((p) => p.closed));
    assert.equal(ws.writes.filter((p) => p.method === "direct.offer").length, count);
  } finally {
    relay.stopLink();
  }
});

test("older native binaries retain the authenticated relay and never signal a peer", async () => {
  start();
  const open = native.rtcOpen;
  try {
    Reflect.deleteProperty(native, "rtcOpen");
    ws.snapshot();
    await flush();
    assert.equal(relay.getDirectTransportInfo(host).kind, "relay");
    assert.equal((await relay.call(host, "terminal.read", { agent: "fixture" })).text, "relay");
    assert.equal(ws.writes.filter((p) => p.method === "webrtc.offer").length, 0);
    assert.equal(listeners.size, 0);
  } finally {
    native.rtcOpen = open;
    relay.stopLink();
  }
});

test("silent RTC blackhole with an active stream falls back without waiting for native close, and does not probe in background", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 100 });
  try {
    start();
    ws.snapshot();
    await flush();
    relay.subscribe(host, "terminal", { agent: "fixture" }, () => {});
    const channel = peers[0]!.rpc;
    let probes = 0;
    channel.send = (text) => {
      if (JSON.parse(text).type === "ping") probes++;
    };
    change("background");
    for (let i = 0; i < 12; i++) mock.timers.tick(5000);
    assert.equal(probes, 0);
    assert.equal(peers[0]!.closed, false);
    change("active");
    for (let i = 0; i < 3 && !peers[0]!.closed; i++) mock.timers.tick(2500);
    assert.ok(probes >= 2);
    assert.equal(relay.getDirectTransportInfo(host).kind, "relay");
    assert.equal(ws.writes.filter((p) => p.stream === "terminal").length, 1);
  } finally {
    relay.stopLink();
    mock.timers.reset();
  }
});

test("a complete older image cannot overwrite the newest RTC image and an unsubscribed stream cannot deliver", async () => {
  start();
  try {
    ws.snapshot();
    await flush();
    const seen: number[] = [];
    const stop = relay.subscribe(host, "portal", { portalId: "p" }, (e) => seen.push(e.seq));
    const channel = peers[0]!.rpc;
    const sub = channel.writes.find((p) => p.stream === "portal")!;
    const deliver = (seq: number) =>
      channel.receive({ type: "stream_event", id: sub.id, event: { kind: "portal_frame", portalId: "p", seq } });
    for (const n of [1, 4, 2, 4, 3, 5]) deliver(n);
    stop();
    deliver(6);
    assert.deepEqual(seen, [1, 4, 5]);
  } finally {
    relay.stopLink();
  }
});

test("native sender accounts for confirmed bytes only, releases a full batch of credits and ignores late receipts", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 100 });
  const send = native.rtcSend;
  const credits: [string, number][] = [];
  const pending: [string, string][] = [];
  Object.assign(native, { rtcConsumed: (id: string, count: number) => credits.push([id, count]) });
  native.rtcSend = (id, data) => {
    pending.push([id, data]);
  };
  try {
    start();
    ws.snapshot();
    await flush();
    const stats = () => relay.getDirectTransportInfo(host).traffic.routes["webrtc-p2p"];
    const before = stats().tx;
    const request = relay.call(host, "terminal.read", { agent: "fixture" });
    await flush();
    assert.equal(pending.length, 1);
    const [id, text] = pending[0]!;
    const bytes = String(new TextEncoder().encode(text).length);
    const queued = stats().tx;
    emit(id, "sent", bytes);
    emit(id, "sent", bytes);
    emit(id, "text", JSON.stringify({ type: "rpc_result", id: JSON.parse(text).id, result: { text: "ok" } }));
    assert.equal((await request).text, "ok");
    assert.equal(queued, before);
    assert.equal(stats().tx, before + Number(bytes));
    for (let i = 0; i < 30; i++) emit(id, "text", '{"type":"pong"}');
    assert.deepEqual(credits, [
      [id, 16],
      [id, 16],
    ]);
    ws.snapshot([]);
    await flush();
    const closedStats = stats();
    emit(id, "sent", bytes);
    emit(id, "text", '{"type":"pong"}');
    assert.deepEqual(stats(), closedStats);
    assert.equal(listeners.size, 0);
  } finally {
    native.rtcSend = send;
    Reflect.deleteProperty(native, "rtcConsumed");
    relay.stopLink();
    mock.timers.reset();
  }
});

test("many active peers share one event subscription and isolate callbacks by id", async () => {
  start();
  try {
    const hosts = Array.from({ length: 12 }, (_, i) => "fixture-" + i);
    ws.snapshot(hosts);
    await flush();
    assert.equal(sessions.size, hosts.length);
    assert.equal(listeners.size, 1);
    ws.snapshot([hosts[0]!]);
    await flush();
    assert.equal(sessions.size, 1);
    assert.equal(listeners.size, 1);
    assert.equal((await relay.call(hosts[0]!, "terminal.read", { agent: "fixture" })).text, "direct");
    ws.snapshot([]);
    await flush();
    assert.equal(listeners.size, 0);
  } finally {
    relay.stopLink();
  }
});

test("both offers unsupported do not trigger a retry storm on renders and active streams", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 100 });
  try {
    start();
    ws.answer = (p) =>
      ws.receive({ type: "rpc_result", id: p.id, error: { code: "unsupported", message: "no peer support" } });
    ws.snapshot();
    await flush();
    const stop = relay.subscribe(host, "terminal", { agent: "fixture" }, () => {});
    for (let i = 0; i < 128; i++) {
      relay.ensureDirectLinkNow(host);
      ws.snapshot();
      await flush();
    }
    for (let i = 0; i < 4; i++) {
      mock.timers.tick(4000);
      await flush();
    }
    assert.equal(ws.writes.filter((p) => p.method === "direct.offer").length, 1);
    assert.equal(ws.writes.filter((p) => p.method === "webrtc.offer").length, 1);
    assert.equal((await relay.call(host, "terminal.read", { agent: "fixture" })).text, "relay");
    stop();
  } finally {
    relay.stopLink();
    mock.timers.reset();
  }
});

test("a busy RTC does not drop other subscriptions or strand a new stream without a relay subscription", async () => {
  const send = native.rtcSend;
  try {
    start();
    ws.snapshot();
    await flush();
    const events: unknown[] = [];
    const old = relay.subscribe(host, "terminal", { agent: "fixture" }, (event) => events.push(event));
    const first = peers[0]!.rpc.writes.find((p) => p.stream === "terminal")!;
    native.rtcSend = () => {};
    const errors: unknown[] = [];
    const sub = relay.subscribe(
      host,
      "portal",
      { portalId: "p", extra: "a".repeat(524288) },
      () => {},
      (e) => errors.push(e),
    );
    assert.equal(ws.writes.filter((p) => p.stream === "portal").length, 1);
    assert.equal(ws.writes.filter((p) => p.stream === "terminal").length, 0);
    peers[0]!.rpc.receive({ type: "stream_event", id: first.id, event: "alive" });
    assert.deepEqual(events, ["alive"]);
    assert.deepEqual(errors, []);
    assert.equal(relay.getDirectTransportInfo(host).kind, "webrtc-p2p");
    sub();
    old();
  } finally {
    native.rtcSend = send;
    relay.stopLink();
  }
});
