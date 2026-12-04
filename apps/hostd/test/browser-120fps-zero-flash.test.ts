import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import {
  buildChromiumLaunchArgs,
  CdpSession,
  normalizeInitialViewport,
  shouldSuppressBlankTransitionFrame,
} from "../src/portal/cdpBrowser.ts";
import { PortalManager } from "../src/portal/index.ts";

test("normalizeInitialViewport clamps valid 4K/ProMotion stage rects and rejects malformed values", () => {
  assert.equal(normalizeInitialViewport(null), null);
  assert.deepEqual(normalizeInitialViewport({ width: 2293.4, height: 1314.2, dpr: 2 }), {
    width: 2293,
    height: 1314,
    dpr: 2,
  });
  assert.deepEqual(normalizeInitialViewport({ width: 5000, height: 4000, dpr: 4 }), {
    width: 3840,
    height: 2160,
    dpr: 3,
  });
  assert.equal(normalizeInitialViewport({ width: 100, height: 50, dpr: 0 }), null);
  assert.deepEqual(normalizeInitialViewport({ width: 250, height: 220, dpr: 0 }), {
    width: 320,
    height: 240,
    dpr: 1,
  });
  assert.equal(normalizeInitialViewport({ width: Number.NaN, height: Number.POSITIVE_INFINITY, dpr: -3 }), null);
});

test("buildChromiumLaunchArgs includes anti-occlusion, IPC-flood, and GPU-rasterization flags for smooth local playback", () => {
  const args = buildChromiumLaunchArgs({
    isHeadlessShell: false,
    runtimeDir: "/tmp/pocket-test-profile",
    viewportW: 2293,
    viewportH: 1314,
    needsNoSandbox: false,
    userAgent: "HeadlessChrome/134.0.0.0",
  });
  assert.ok(args.includes("--disable-backgrounding-occluded-windows"));
  assert.ok(args.includes("--disable-ipc-flooding-protection"));
  assert.ok(args.includes("--enable-gpu-rasterization"));
});

test("shouldSuppressBlankTransitionFrame suppresses white loading flashes while allowing painted frames and safety valve", () => {
  assert.equal(
    shouldSuppressBlankTransitionFrame({
      url: "https://www.bilibili.com/video/BV1test",
      byteLength: 4200,
      width: 2293,
      height: 1314,
      loading: true,
      hadPriorFrame: true,
      transitionAgeMs: 900,
    }),
    true,
  );

  assert.equal(
    shouldSuppressBlankTransitionFrame({
      url: "about:blank",
      byteLength: 1800,
      width: 1920,
      height: 1080,
      loading: false,
      hadPriorFrame: true,
      transitionAgeMs: 250,
    }),
    true,
  );

  assert.equal(
    shouldSuppressBlankTransitionFrame({
      url: "https://www.bilibili.com/video/BV1test",
      byteLength: 92_000,
      width: 2293,
      height: 1314,
      loading: true,
      hadPriorFrame: true,
      transitionAgeMs: 400,
    }),
    false,
  );

  assert.equal(
    shouldSuppressBlankTransitionFrame({
      url: "https://example.com/minimal",
      byteLength: 3500,
      width: 1280,
      height: 820,
      loading: false,
      hadPriorFrame: true,
      transitionAgeMs: 600,
    }),
    false,
  );

  assert.equal(
    shouldSuppressBlankTransitionFrame({
      url: "https://example.com",
      byteLength: 2000,
      width: 2293,
      height: 1314,
      loading: true,
      hadPriorFrame: false,
      transitionAgeMs: 100,
    }),
    false,
  );

  assert.equal(
    shouldSuppressBlankTransitionFrame({
      url: "https://slow-blank.example.com",
      byteLength: 2000,
      width: 2293,
      height: 1314,
      loading: true,
      hadPriorFrame: true,
      transitionAgeMs: 8500,
    }),
    false,
  );

  // 500-iteration fuzz across resolutions & byte sizes: never throws, monotonic in byteLength.
  for (let i = 0; i < 500; i += 1) {
    const w = 320 + ((i * 73) % 3520);
    const h = 240 + ((i * 59) % 1920);
    const tiny = shouldSuppressBlankTransitionFrame({
      url: "https://fuzz.example.com",
      byteLength: 512,
      width: w,
      height: h,
      loading: true,
      hadPriorFrame: true,
      transitionAgeMs: 1000,
    });
    const rich = shouldSuppressBlankTransitionFrame({
      url: "https://fuzz.example.com",
      byteLength: 180_000,
      width: w,
      height: h,
      loading: true,
      hadPriorFrame: true,
      transitionAgeMs: 1000,
    });
    assert.equal(tiny, true);
    assert.equal(rich, false);
  }
});

test("CdpSession.connect pre-sizes caller 2293x1314 viewport BEFORE Page.startScreencast (both constructor & connect opts)", async (t) => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const port = (wss.address() as AddressInfo).port;

  wss.on("connection", (ws: any) => {
    ws.on("message", (raw: Buffer) => {
      const msg = JSON.parse(raw.toString("utf8")) as { id: number; method: string; params?: Record<string, unknown> };
      calls.push({ method: msg.method, params: msg.params ?? {} });
      if (msg.method === "Browser.getVersion") {
        ws.send(JSON.stringify({ id: msg.id, result: { product: "Chrome/134.0.0.0", userAgent: "HeadlessChrome/134.0.0.0" } }));
      } else {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
  });

  t.after(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  // Path A: viewport supplied via connect() opts
  const s1 = new CdpSession("ptl-aib-vp1", "tgt-vp1", "about:blank");
  s1.onFrame(() => {});
  t.after(() => s1.close());
  await s1.connect(`ws://127.0.0.1:${port}`, {
    skipInitialNavigate: true,
    initialViewport: { width: 2293, height: 1314, dpr: 2 },
  });

  const mIdx = calls.findIndex((c) => c.method === "Emulation.setDeviceMetricsOverride");
  const scIdx = calls.findIndex((c) => c.method === "Page.startScreencast");
  assert.ok(mIdx >= 0 && scIdx > mIdx, "Emulation.setDeviceMetricsOverride must run before Page.startScreencast");
  assert.equal(calls[mIdx]!.params.width, 2293);
  assert.equal(calls[mIdx]!.params.height, 1314);
  assert.equal(calls[mIdx]!.params.deviceScaleFactor, 2);

  // Path B: viewport supplied via CdpSession constructor
  calls.length = 0;
  const s2 = new CdpSession("ptl-aib-vp2", "tgt-vp2", "about:blank", undefined, false, {
    width: 2560,
    height: 1440,
    dpr: 1,
  });
  s2.onFrame(() => {});
  t.after(() => s2.close());
  await s2.connect(`ws://127.0.0.1:${port}`, { skipInitialNavigate: true });
  const mIdx2 = calls.findIndex((c) => c.method === "Emulation.setDeviceMetricsOverride");
  assert.ok(mIdx2 >= 0);
  assert.equal(calls[mIdx2]!.params.width, 2560);
  assert.equal(calls[mIdx2]!.params.height, 1440);
});

test("CdpSession suppresses blank screencast frames during navigation while ACKing them immediately and emitting real painted frames", async (t) => {
  const ackedSessionIds: number[] = [];
  let serverWs: any = null;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const port = (wss.address() as AddressInfo).port;

  wss.on("connection", (ws: any) => {
    serverWs = ws;
    ws.on("message", (raw: Buffer) => {
      const msg = JSON.parse(raw.toString("utf8")) as { id: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "Page.screencastFrameAck") {
        ackedSessionIds.push(Number(msg.params?.sessionId ?? 0));
      }
      if (msg.method === "Browser.getVersion") {
        ws.send(JSON.stringify({ id: msg.id, result: { product: "Chrome/134.0.0.0", userAgent: "HeadlessChrome/134.0.0.0" } }));
      } else {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
  });

  t.after(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  const receivedByteLengths: number[] = [];
  const session = new CdpSession("ptl-aib-blank", "tgt-blank", "https://example.com", undefined, false, {
    width: 2293,
    height: 1314,
    dpr: 1,
  });
  session.onFrame((f) => {
    receivedByteLengths.push(f.rawBytes?.byteLength ?? Buffer.from(f.data, "base64").byteLength);
  });
  t.after(() => session.close());

  await session.connect(`ws://127.0.0.1:${port}`, { skipInitialNavigate: true });

  // Frame 1: initial painted frame (50KB) -> must be emitted
  const paintedBuf = Buffer.alloc(50_000, 0x5a);
  serverWs.send(JSON.stringify({
    method: "Page.screencastFrame",
    params: { sessionId: 1, data: paintedBuf.toString("base64"), metadata: { deviceWidth: 2293, deviceHeight: 1314 } },
  }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(receivedByteLengths.length, 1);

  // Start navigation transition + emit 3 tiny pure-white loading frames (2KB each) -> MUST be suppressed yet ACKed!
  session.markTransitionStart(true);
  serverWs.send(JSON.stringify({ method: "Page.frameStartedLoading", params: { frameId: "main" } }));
  const whiteBuf = Buffer.alloc(2_000, 0xff);
  for (const sid of [2, 3, 4]) {
    serverWs.send(JSON.stringify({
      method: "Page.screencastFrame",
      params: { sessionId: sid, data: whiteBuf.toString("base64"), metadata: { deviceWidth: 2293, deviceHeight: 1314 } },
    }));
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(receivedByteLengths.length, 1, "white loading frames must be suppressed while preserving prior painted frame");
  assert.deepEqual(ackedSessionIds.slice(-3), [2, 3, 4], "suppressed frames must STILL be ACKed immediately so CDP screencast never stalls");

  // Frame 5: new page paints real content (65KB) -> MUST pass immediately!
  const nextPaintedBuf = Buffer.alloc(65_000, 0x3c);
  serverWs.send(JSON.stringify({
    method: "Page.screencastFrame",
    params: { sessionId: 5, data: nextPaintedBuf.toString("base64"), metadata: { deviceWidth: 2293, deviceHeight: 1314 } },
  }));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(receivedByteLengths.length, 2, "first real painted frame after transition must commit immediately");
  assert.equal(receivedByteLengths[1], 65_000);
});

test("CdpSession interactive fastOpen returns in <300ms on navigate, reload, back, forward without blocking on loadEventFired", async (t) => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const port = (wss.address() as AddressInfo).port;

  wss.on("connection", (ws: any) => {
    ws.on("message", (raw: Buffer) => {
      const msg = JSON.parse(raw.toString("utf8")) as { id: number; method: string };
      if (msg.method === "Browser.getVersion") {
        ws.send(JSON.stringify({ id: msg.id, result: { product: "Chrome/134.0.0.0", userAgent: "HeadlessChrome/134.0.0.0" } }));
      } else if (msg.method === "Page.getNavigationHistory") {
        ws.send(JSON.stringify({
          id: msg.id,
          result: {
            currentIndex: 1,
            entries: [
              { id: 1, url: "https://example.com/a", title: "A" },
              { id: 2, url: "https://example.com/b", title: "B" },
              { id: 3, url: "https://example.com/c", title: "C" },
            ],
          },
        }));
      } else if (msg.method === "Page.captureScreenshot") {
        ws.send(JSON.stringify({ id: msg.id, result: { data: "" } }));
      } else {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
  });

  t.after(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  const session = new CdpSession("ptl-aib-fast", "tgt-fast", "https://example.com/b");
  t.after(() => session.close());
  await session.connect(`ws://127.0.0.1:${port}`, { skipInitialNavigate: true });

  const tNav = Date.now();
  await session.navigateTo("https://example.com/slow-ad-site", 2_000, { fastOpen: true });
  assert.ok(Date.now() - tNav < 300, "navigateTo(fastOpen=true) must not block on loadEventFired");

  const tRel = Date.now();
  await session.reload(2_000, { fastOpen: true });
  assert.ok(Date.now() - tRel < 300, "reload(fastOpen=true) must not block on loadEventFired");

  const tBack = Date.now();
  await session.goBackOrForward("back", 2_000, { fastOpen: true });
  assert.ok(Date.now() - tBack < 300, "goBackOrForward(back, fastOpen=true) must not block on loadEventFired");

  const tFwd = Date.now();
  await session.goBackOrForward("forward", 2_000, { fastOpen: true });
  assert.ok(Date.now() - tFwd < 300, "goBackOrForward(forward, fastOpen=true) must not block on loadEventFired");
});

test("PortalManager.subscribe honors 120fps and 3840px width for local ProMotion/4K displays", () => {
  const pm = new PortalManager({
    hostId: () => "host-local",
    getAgents: () => [],
    getTerminals: () => new Map(),
    getFilesOptions: () => ({}),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => false,
    onPortalEvent: () => {},
  });
  const unsub = pm.subscribe(
    "stream-120",
    { portalId: "ptl-aib-120", fps: 120, maxWidth: 3840, quality: 84, showCursor: true },
    () => {},
  );
  const watchers = (pm as unknown as { streamWatchers: Map<string, { fps: number; maxWidth: number }> }).streamWatchers;
  const watcher = watchers.get("stream-120");
  unsub();
  pm.stop();

  assert.ok(watcher);
  assert.equal(watcher.fps, 120);
  assert.equal(watcher.maxWidth, 3840);
});
