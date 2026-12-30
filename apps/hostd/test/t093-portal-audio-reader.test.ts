import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { setImmediate as drain } from "node:timers/promises";
import {
  isPortalAudioEvent, PORTAL_AUDIO_BYTES, PORTAL_AUDIO_ENCODING, PORTAL_AUDIO_FRAMES, PORTAL_AUDIO_RATE,
  type PortalAudioEvent, type PortalItem,
} from "@herdr-pocket/protocol";
import { PortalAudioRouter, PORTAL_AUDIO_READER } from "../src/portal/portalAudio.ts";
import type { CdpBrowserPool } from "../src/portal/cdpBrowser.ts";

const url = "https://pocket.example.com/listen";
const mediaUrl = new URL("/sample.wav", url).href;
const owner = "viewer";
const portalId = "portal";
const agentKey = "source/session";
const pageId = "main";
const loaderId = "document";
const targetId = "new-page";
const request = { kind: "browser" as const, viewerId: owner, agentKey, url };

// Exercise the installed reader, not a mock of its state machine. The DOM and both
// ends of the session are synthetic; no browser, physical output or network.
function scene() {
  const stats = { contexts: 0, closes: 0, tracks: 0, captures: 0, silentSink: false };
  const out = new Float32Array(PORTAL_AUDIO_FRAMES);
  const input = new Float32Array(PORTAL_AUDIO_FRAMES);
  let current: { onaudioprocess: null | ((event: unknown) => void) } | undefined;
  const window = new EventTarget() as EventTarget & { top: unknown };
  window.top = window;
  const document = { querySelectorAll: () => [el] };
  const el = Object.assign(new EventTarget(), {
    currentSrc: mediaUrl, ownerDocument: document, readyState: 4, paused: true, volume: 1,
    srcObject: null, mediaKeys: null, error: null, muted: false, crossOrigin: null,
    ended: false, seeking: false, isConnected: true,
    captureStream() {
      stats.captures++;
      const track = { readyState: "live", enabled: true, muted: false, stop() { stats.tracks++; } };
      return { getAudioTracks: () => [track], getVideoTracks: () => [], getTracks: () => [track] };
    },
  });
  class Context {
    state = "running";
    sampleRate: number;
    destination = {};
    constructor(opts: { sampleRate: number }) {
      stats.contexts++;
      this.sampleRate = opts.sampleRate;
      assert.equal(this.sampleRate, PORTAL_AUDIO_RATE);
    }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor(frames: number, channels: number, outputs: number) {
      assert.deepEqual([frames, channels, outputs], [PORTAL_AUDIO_FRAMES, 1, 1]);
      const proc = { onaudioprocess: null, connect() {}, disconnect() {} };
      current = proc;
      return proc;
    }
    async resume() {}
    async close() { stats.closes++; }
  }
  function block(sign = 1) {
    // A bipolar calibration impulse with a known sign on either side of a seek.
    input.fill(0);
    input[0] = sign;
    input[1] = -sign;
    out.fill(1);
    current?.onaudioprocess?.({
      inputBuffer: { getChannelData: () => input },
      outputBuffer: { getChannelData: () => out },
    });
    stats.silentSink = out.every(v => v === 0);
  }
  const globals = {
    AbortController, AudioContext: Context, HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    window, document, location: new URL(url), URL, btoa, performance,
    setTimeout, clearTimeout,
  };
  return {
    globals, stats, el, block,
    fire(name: string) { el.dispatchEvent(new Event(name)); },
    play() { el.paused = false; el.dispatchEvent(new Event("playing")); },
  };
}

type Reader = { pull(): Promise<unknown>; stop(): void };
function fixture(offer = true) {
  const dom = scene();
  const router = new PortalAudioRouter();
  const identity = { hostId: "source", allowed: true, unique: true, blackout: false, buffered: 0 };
  const frame = { id: pageId, loaderId, url };
  const calls: string[] = [];
  const readers = new Map<string, Reader>();
  const events: PortalAudioEvent[] = [];
  const taps = new Set<(method: string, data: unknown) => void>();
  let beforeInstall: (() => void) | undefined;
  let onPacket: (() => void) | undefined;
  const session = {
    url, targetId, docGeneration: 1, closed: false, isAuthBlackout: () => identity.blackout,
    onCdpEvent(fn: (method: string, data: unknown) => void) { taps.add(fn); return () => taps.delete(fn); },
    async rawCdp(method: string, args: Record<string, unknown>) {
      calls.push(method);
      if (method === "Page.getFrameTree") return { frameTree: { frame: { ...frame } } };
      if (method === "Page.createIsolatedWorld") {
        assert.equal(args.frameId, pageId);
        beforeInstall?.();
        return { executionContextId: session.docGeneration };
      }
      if (method === "Runtime.evaluate") {
        assert.equal(args.contextId, session.docGeneration);
        assert.equal(args.expression, PORTAL_AUDIO_READER);
        const objectId = randomUUID();
        readers.set(objectId, runInNewContext(String(args.expression), dom.globals));
        return { result: { objectId } };
      }
      const key = String(args.objectId);
      if (method === "Runtime.releaseObject") return readers.delete(key);
      assert.equal(method, "Runtime.callFunctionOn");
      const reader = readers.get(key);
      assert.ok(reader);
      const action = runInNewContext("(" + String(args.functionDeclaration) + ")");
      const value = await action.call(reader);
      if (value?.state === "pcm") onPacket?.();
      return { result: { value } };
    },
  };
  const pool = {
    get: () => session,
    isExclusiveAudioTarget: () => identity.unique,
    open: async (_: string, target: string, options?: { viewerAudioCandidate?: boolean }) => ({
      targetId, url: target, title: "", audioCandidate: offer && options?.viewerAudioCandidate,
    }),
  } as unknown as CdpBrowserPool;
  const item: PortalItem = {
    hostId: identity.hostId, id: portalId, agentKey, kind: "browser", canInteract: true,
    createdAt: 0, updatedAt: 0, title: "",
  };
  async function open(req: Parameters<PortalAudioRouter["open"]>[3] = request) {
    await router.open(pool, portalId, url, req, identity.hostId);
    Object.assign(item, router.capability(portalId));
  }
  function subscribe(viewer = owner, agent = agentKey, nonce: string = randomUUID()) {
    return router.subscribe({
      portalId, agent, getBufferedBytes: () => identity.buffered, audio: { nonce, authorized: () => identity.allowed },
    }, viewer, ev => {
      assert.ok(isPortalAudioEvent(ev));
      assert.equal(ev.portalId, portalId);
      events.push(ev);
    }, pool, () => identity.hostId, () => item);
  }
  return {
    ...dom, open, subscribe, item, identity, router, events, calls, session, frame, taps, readers,
    packets: () => events.filter(ev => ev.state === "pcm"),
    before(fn: () => void) { beforeInstall = fn; },
    intercept(fn: () => void) { onPacket = fn; },
  };
}

test("ordinary pages, unowned tabs and wrong viewer/agent cannot start an audio reader", async () => {
  for (const req of [{ ...request, viewerId: undefined }, { ...request, kind: "html" as const },
    { ...request, url: "about:blank" }, { ...request, url: undefined }]) {
    const f = fixture();
    await f.open(req);
    assert.equal(f.item.audio, undefined);
    f.subscribe();
    await drain();
    assert.equal(f.events[0]?.state, "denied");
    assert.equal(f.calls.length, 0);
  }
  const shared = fixture(false);
  await shared.open();
  assert.equal(shared.item.audio, undefined);
  const f = fixture();
  await f.open();
  assert.equal(f.item.audio, PORTAL_AUDIO_ENCODING);
  assert.equal(f.calls.length, 0);
  f.subscribe("other");
  f.subscribe(owner, "other");
  f.identity.allowed = false;
  f.subscribe();
  assert.throws(() => f.subscribe(owner, agentKey, ""), /无效/);
  await drain();
  assert.deepEqual(f.events.map(ev => ev.state), ["denied", "denied", "denied"]);
  assert.equal(f.calls.length, 0);
});

test("single tap, exact LE data and sequence, bounded delivery, pause/seek flush, mute and new gesture", async () => {
  const f = fixture();
  await f.open();
  const nonce = randomUUID();
  const stop = f.subscribe(owner, agentKey, nonce);
  f.router.attachViewer(portalId, owner);
  await drain();
  assert.equal(f.stats.captures, 0);
  assert.equal(f.events.at(-1)?.state, "waiting");
  f.play();
  f.block();
  await drain();
  assert.ok(f.stats.silentSink);
  assert.equal(f.packets().length, 1);
  const first = Buffer.from(f.packets()[0]!.pcm, "base64");
  assert.equal(first.length, PORTAL_AUDIO_BYTES);
  assert.equal(first.readInt16LE(0), 32767);
  assert.equal(first.readInt16LE(2), -32767);
  f.identity.buffered = Number.MAX_SAFE_INTEGER;
  f.block();
  await drain();
  assert.equal(f.packets().length, 1);
  f.identity.buffered = 0;
  f.el.seeking = true;
  f.fire("seeking");
  await drain();
  assert.equal(f.events.at(-1)?.state, "seeking");
  f.el.seeking = false;
  f.fire("seeked");
  f.block(-1);
  await drain();
  assert.equal(Buffer.from(f.packets()[1]!.pcm, "base64").readInt16LE(0), -32767);
  f.el.paused = true;
  f.fire("pause");
  await drain();
  assert.equal(f.events.at(-1)?.state, "paused");
  f.play();
  f.el.muted = true;
  f.fire("volumechange");
  await drain();
  assert.equal(f.events.at(-1)?.state, "ended");
  assert.ok(f.events.every((e, i) => e.seq === i + 1 && e.audioNonce === nonce));
  assert.equal(f.readers.size, 0);
  assert.equal(f.stats.captures, f.stats.closes);
  assert.equal(f.stats.captures, f.stats.tracks);
  stop();
  f.subscribe(owner, agentKey, nonce);
  await drain();
  assert.equal(f.events.at(-1)?.state, "interrupted");
  f.el.muted = false;
  const another = f.subscribe();
  f.subscribe();
  await drain();
  assert.equal(f.readers.size, 1);
  assert.ok(f.events.some(e => e.state === "busy"));
  another();
  await drain();
  assert.equal(f.readers.size, 0);
  assert.equal(f.taps.size, 0);
});

test("no cross-origin, credentials, stream, protected, ambiguous, nested, or missing-capability capture", async () => {
  type Fixture = ReturnType<typeof fixture>;
  const cases: Array<(f: Fixture) => void> = [
    f => { f.el.currentSrc = "https://media.example.com/other.wav"; },
    f => { f.el.currentSrc = "blob:" + mediaUrl; },
    f => { f.el.currentSrc = "data:audio/wav;base64,"; },
    f => { f.el.currentSrc = "https://invalid@pocket.example.com/sample.wav"; },
    f => { Object.assign(f.el, { crossOrigin: "use-credentials" }); },
    f => { Object.assign(f.el, { srcObject: {} }); },
    f => { Object.assign(f.el, { mediaKeys: {} }); },
    f => { Object.assign(f.el, { captureStream: undefined }); },
    f => { f.el.isConnected = false; },
    f => { f.globals.window.top = {}; },
    f => { f.globals.document.querySelectorAll = () => []; },
    f => { f.globals.document.querySelectorAll = () => [f.el, f.el]; },
    f => { Object.assign(f.globals, { AudioContext: undefined }); },
  ];
  for (const mutate of cases) {
    const f = fixture();
    await f.open();
    mutate(f);
    f.subscribe();
    await drain();
    f.play();
    assert.ok(["unsupported", "denied", "busy"].includes(f.events.at(-1)!.state));
    assert.equal(f.stats.captures, 0);
    assert.equal(f.readers.size, 0);
  }
});

test("document replacement before install or after pulling a block revokes the exact page", async () => {
  const stale = fixture();
  await stale.open();
  stale.before(() => { stale.frame.loaderId = "replacement"; });
  stale.subscribe();
  await drain();
  assert.ok(!stale.calls.includes("Runtime.evaluate"));
  const after: Array<(f: ReturnType<typeof fixture>) => void> = [
    f => { f.session.docGeneration++; }, f => { f.session.closed = true; },
    f => { f.item.id = "another"; }, f => { f.identity.hostId = "another"; },
    f => { f.identity.allowed = false; }, f => { f.identity.blackout = true; },
    f => { f.identity.unique = false; }, f => { f.item.agentKey = "different"; },
    f => { f.session.targetId = "new"; }, f => { f.item.hostId = "new"; },
    f => { f.router.close(portalId); }, f => { f.router.clear(); },
    f => { f.router.attachViewer(portalId, "other"); },
    f => { f.taps.forEach(t => t("Page.frameNavigated", { frame: { id: pageId } })); },
    f => { f.taps.forEach(t => t("Runtime.executionContextsCleared", {})); },
  ];
  for (const mutate of after) {
    const f = fixture();
    await f.open();
    f.subscribe();
    await drain();
    f.play();
    f.intercept(() => mutate(f));
    f.block();
    await drain();
    assert.equal(f.packets().length, 0);
    assert.equal(f.events.at(-1)?.state, "changed");
    assert.equal(f.taps.size, 0);
    if (f.session.closed) for (const reader of f.readers.values()) reader.stop();
    assert.equal(f.stats.tracks, 1);
  }
});

test("stop before install, during a pull or after source replacement never replays a late block", async () => {
  const early = fixture();
  await early.open();
  const cancel = early.subscribe();
  cancel();
  await drain();
  assert.equal(early.calls.length, 0);
  for (const mode of ["stop", "change", "encrypted"]) {
    const f = fixture();
    await f.open();
    const stop = f.subscribe();
    await drain();
    f.play();
    if (mode === "stop") f.intercept(stop);
    if (mode === "change") f.el.currentSrc = new URL("/changed.wav", url).href;
    if (mode === "encrypted") f.fire("encrypted");
    f.block();
    await drain();
    assert.equal(f.packets().length, 0);
    assert.equal(f.readers.size, 0);
    assert.equal(f.stats.tracks, 1);
    assert.equal(f.stats.closes, 1);
  }
});

test("authenticated host stream → manager → one viewer; no media in list, watcher or general events", async t => {
  const { Host } = await import("../src/host.ts");
  const { PortalManager } = await import("../src/portal/index.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const stateDir = await mkdtemp(join(tmpdir(), "portal-audio-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const f = fixture();
  const globalEvents: unknown[] = [];
  const manager = new PortalManager({
    stateDir,
    hostId: () => f.identity.hostId, getAgents: () => [], getTerminals: () => new Map(),
    getFilesOptions: () => { throw new Error("no file reads"); },
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => true, onPortalEvent: ev => { globalEvents.push(ev); },
  });
  Object.assign(f.session, { getLatestFrame: () => null, captureOnce: async () => null });
  Object.assign(manager, { browser: {
    open: async () => ({ url, targetId, audioCandidate: true }),
    get: () => f.session, isExclusiveAudioTarget: () => true, close() {},
  } });
  const { item } = await manager.openPortal({ kind: "browser", viewerId: owner, url });
  assert.equal(item.audio, PORTAL_AUDIO_ENCODING);
  const devices = new Map([owner, "other"].map(id => [id, { id, kind: "viewer" }]));
  const opts = { readOnly: false, allow: [owner, "other"] };
  const host: InstanceType<typeof Host> = Object.assign(Object.create(Host.prototype), {
    devices, opts, portal: manager, note() {}, who: (id: string) => id,
    streamMeta: new Map(), streamReply: new Map(), streamPeerBufferedBytes: new Map(),
    streamSentPortalFrame: new Set(), streamStops: new Map(),
  });
  const openStream = async (from: string) => {
    const id = randomUUID();
    const packets: PortalAudioEvent[] = [];
    let error: string | undefined;
    await host["handleStreamSubscribe"]({
      type: "stream_subscribe", id, from, stream: "portal",
      params: { audioNonce: randomUUID(), audioOnly: true, portalId: item.id, viewerId: owner },
    }, frame => {
      if (frame.type === "stream_open") error = frame.error?.code;
      if (frame.type === "stream_event") {
        assert.equal(frame.id, id);
        assert.ok(isPortalAudioEvent(frame.event));
        packets.push(frame.event);
      }
    });
    await drain();
    return { packets, error, stop: () => host["stopStream"](id) };
  };
  opts.readOnly = true;
  assert.equal((await openStream(owner)).error, "forbidden");
  opts.readOnly = false;
  assert.equal((await openStream("unpaired")).error, "forbidden");
  const other = await openStream("other");
  assert.equal(other.packets.at(-1)?.state, "denied");
  assert.equal(f.calls.length, 0);
  const real = await openStream(owner);
  assert.equal(real.error, undefined);
  f.play();
  f.block();
  await drain();
  assert.equal(real.packets.at(-1)?.state, "pcm");
  assert.equal(other.packets.length, 1);
  assert.equal(manager["streamWatchers"].size, 0);
  assert.ok(globalEvents.every(ev => !isPortalAudioEvent(ev)));
  assert.ok(manager.listPortals().every(p => !("pcm" in p)));
  devices.delete(owner);
  f.block();
  await drain();
  assert.equal(real.packets.at(-1)?.state, "changed");
  assert.equal(f.readers.size, 0);
  real.stop();
  other.stop();
  manager.closePortal(item.id);
  assert.equal(host["streamStops"].size, 0);
});
