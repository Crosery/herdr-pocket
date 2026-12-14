import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PortalFramePayload, PortalStreamEvent } from "@herdr-pocket/protocol";
import { PortalManager } from "../src/portal/index.ts";
import { CdpSession } from "../src/portal/cdpBrowser.ts";

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.UTC(2026, 0, 1) });
  const portalId = "view";
  const manager = Object.create(PortalManager.prototype) as PortalManager;
  const item = { id: portalId, kind: "browser", title: "Test" };
  const sessions: CdpSession[] = [];
  const createPage = () => {
    const page = new CdpSession(portalId, "tab", "about:blank");
    sessions.push(page);
    return page;
  };
  let page = createPage();
  Object.assign(manager, {
    items: new Map([[portalId, item]]),
    streamWatchers: new Map(),
    deps: { onPortalEvent() {} },
    stopEgoPage() {},
    ensureWindowDeltaWatcher() {},
    resolveBrowserSession: () => page,
  });
  const watch = (id: string, viewer = id, quality = 82) => {
    const sent: number[] = [],
      watermarks: number[] = [];
    const stop = manager.subscribe(
      id,
      { portalId, fps: 24, quality, maxWidth: 2560 },
      (e) => {
        if (e.kind === "portal_frame") sent.push(e.seq);
        if (e.kind === "portal_heartbeat") watermarks.push(e.lastSentSeq!);
      },
      viewer,
    );
    return { sent, stop, watermarks, ack: (seq: number) => manager.sendInput(portalId, { type: "ack", seq }, viewer) };
  };
  const emit = (seq: number, mime: PortalFramePayload["mime"] = "image/jpeg") =>
    page["emitFrame"]({ portalId, seq, mime, width: 800, height: 600, data: "AQ==", at: Date.now() });
  t.after(() => {
    for (const id of manager["streamWatchers"].keys()) manager.unsubscribe(id);
    for (const p of sessions) p.close();
  });
  return {
    watch,
    emit,
    manager,
    get page() {
      return page;
    },
    switchPage() {
      page = createPage();
      manager["attachBrowserWatchersForPortal"](portalId);
    },
  };
}

test("an acknowledged browser stream sends two frames ahead and replaces pending motion with the newest still", async (t) => {
  const { watch, emit } = setup(t);
  const viewer = watch("slow");
  emit(1);
  await viewer.ack(1);
  for (let i = 2; i < 32768; i++) emit(i);
  emit(32768, "image/png");
  assert.equal(viewer.sent.length, 3);
  await viewer.ack(3);
  assert.deepEqual(viewer.sent, [1, 2, 3, 32768]);
  emit(32769);
  emit(32770);
  assert.equal(viewer.sent.at(-1), 32769, "sequence gaps do not count as in-flight frames");
  for (const n of [2, 3, 32767, 32770, NaN, Infinity, 1e12]) await viewer.ack(n);
  assert.equal(viewer.sent.at(-1), 32769, "only a sent, outstanding sequence can grant credit");
  await viewer.ack(32768);
  assert.equal(viewer.sent.at(-1), 32770);
  await viewer.ack(32770);
  t.mock.timers.tick(10000);
  assert.equal(viewer.sent.length, 6, "no redraw after the last ACK");
  assert.ok(viewer.watermarks.every((x) => x === 32770));
});

test("fast viewers, stalled viewers and legacy non-ACK viewers of the same page are independent", async (t) => {
  const { watch, emit, manager } = setup(t);
  const fast = watch("fast"),
    legacy = watch("legacy"),
    slow = watch("slow");
  emit(1);
  await fast.ack(1);
  await slow.ack(1);
  for (let i = 2; i <= 4096; i++) {
    emit(i);
    await fast.ack(i);
  }
  assert.equal(legacy.sent.length, 4096);
  assert.equal(fast.sent.length, 4096);
  assert.equal(slow.sent.length, 3);
  assert.equal(manager["streamWatchers"].get("slow")!.lastAckedSeq, 1);
  assert.equal(manager["streamWatchers"].get("fast")!.sentAtBySeq.size, 0);
  await slow.ack(3);
  assert.deepEqual(slow.sent, [1, 2, 3, 4096]);
});

test("losing both ACKs eventually releases just the newest frame and the idle watermark", async (t) => {
  const { watch, emit } = setup(t);
  const viewer = watch("silent");
  emit(1);
  await viewer.ack(1);
  emit(2);
  emit(3);
  emit(4);
  emit(5, "image/png");
  assert.equal(viewer.sent.at(-1), 3);
  for (let i = 0; i < 5; i++) t.mock.timers.tick(400);
  assert.deepEqual(viewer.sent, [1, 2, 3, 5]);
  assert.equal(viewer.watermarks.at(-1), 5);
  await viewer.ack(5);
  emit(6);
  emit(7);
  assert.equal(viewer.sent.at(-1), 7);
});

for (const action of ["tab", "unsubscribe", "replacement", "blackout"] as const) {
  test(`a queued frame cannot outlive ${action}`, async (t) => {
    const fixture = setup(t);
    const { watch, emit } = fixture;
    const viewer = watch("viewer");
    emit(1);
    await viewer.ack(1);
    emit(2);
    emit(3);
    emit(4);
    if (action === "tab") {
      fixture.switchPage();
      emit(1);
    }
    if (action === "unsubscribe") viewer.stop();
    if (action === "replacement") {
      const next = watch("viewer", "next");
      viewer.stop();
      emit(5);
      assert.equal(next.sent.at(-1), 5);
    }
    if (action === "blackout") fixture.page.setAuthBlackout(true);
    await viewer.ack(3);
    t.mock.timers.tick(2000);
    assert.deepEqual(viewer.sent, action === "tab" ? [1, 2, 3, 5] : [1, 2, 3]);
  });
}

test("sustained JPEG replacement reduces motion cost even when bounded RTT stays below the old slow threshold", async (t) => {
  const { watch, emit, page, manager } = setup(t);
  const viewer = watch("viewer");
  emit(1);
  await viewer.ack(1);
  for (let seq = 2; seq <= 160; seq += 4) {
    for (let i = 0; i < 4; i++) emit(seq + i);
    t.mock.timers.tick(50);
    await viewer.ack(viewer.sent.at(-1)!);
  }
  const w = manager["streamWatchers"].get("viewer")!;
  assert.ok(w.effectiveMaxWidth < w.maxWidth, "do not keep encoding at full size while replacing every other frame");
  assert.ok(w.effectiveMaxWidth >= 960);
  const stills: string[] = [];
  Object.assign(page, {
    captureOnce: async (_force: boolean, _quality: unknown, format: string) => stills.push(format),
  });
  page["scheduleIdleSharpFrame"]();
  t.mock.timers.tick(1000);
  assert.deepEqual(stills, ["png"], "a full-quality subscription still gets one lossless idle frame");
});

test("slow motion cannot turn the requested lossless still into a JPEG or enlarge a narrow preview", async (t) => {
  const { watch, emit, page, manager } = setup(t);
  const viewer = watch("viewer");
  manager.subscribe("preview", { portalId: "view", quality: 55, fps: 15, maxWidth: 640 }, () => {}, "mini");
  for (let seq = 1; seq <= 12; seq++) {
    emit(seq);
    t.mock.timers.tick(240);
    await viewer.ack(seq);
    await manager.sendInput("view", { type: "ack", seq }, "mini");
    if (seq === 5) t.mock.timers.tick(5000);
  }
  assert.ok(manager["streamWatchers"].get("preview")!.effectiveMaxWidth <= 640);
  assert.ok(page["screencastQuality"] < 72);
  const stills: string[] = [];
  Object.assign(page, {
    captureOnce: async (_force: boolean, _quality: unknown, format: string) => stills.push(format),
  });
  page["scheduleIdleSharpFrame"]();
  t.mock.timers.tick(1000);
  assert.deepEqual(stills, ["png"]);
  viewer.stop();
  page["scheduleIdleSharpFrame"]();
  t.mock.timers.tick(1000);
  assert.deepEqual(stills, ["png", "jpeg"], "removing the full viewer restores the small preview policy");
});

test("the authenticated Host viewer owns its portal ACKs and config across concurrent subscriptions", async (t) => {
  const { Host } = await import("../src/host.ts");
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "t", deviceId: "test", name: "test" },
    autoStartUniflo: false,
    autoUpgrade: false,
    log() {},
  });
  const { manager, emit } = setup(t);
  Object.assign(host, { portal: manager });
  Object.assign(manager, { captureFrame: async () => ({ frame: null }) });
  const viewers = Array.from({ length: 64 }, (_, i) => `viewer-${i}`);
  const seen = new Map<string, number[]>();
  const send = async (from: string, input: unknown) => {
    let result: unknown;
    await host["handleRpc"](
      {
        type: "rpc",
        from,
        id: `rpc-${from}`,
        method: "portal.input",
        params: { portalId: "view", input, viewerId: viewers[0] },
      },
      (r) => {
        result = r;
      },
    );
    assert.ok(result && !("error" in (result as object)), JSON.stringify(result));
  };
  await Promise.all(
    viewers.map(async (from) => {
      const seqs: number[] = [];
      seen.set(from, seqs);
      await host["handleStreamSubscribe"](
        {
          type: "stream_subscribe",
          id: `stream-${from}`,
          from,
          stream: "portal",
          params: { portalId: "view", maxWidth: 2560, quality: 82, viewerId: viewers[0] },
        },
        (r) => {
          if (r.type !== "stream_event") return;
          const event = r.event as PortalStreamEvent;
          if (event.kind === "portal_frame") seqs.push(event.seq);
        },
      );
      assert.ok(manager["streamWatchers"].has(`stream-${from}`));
    }),
  );
  emit(1);
  await Promise.all(viewers.map((from) => send(from, { type: "ack", seq: 1 })));
  for (let seq = 2; seq <= 65; seq++) {
    emit(seq);
    await Promise.all(viewers.filter((_, i) => i % 2 === 0).map((from) => send(from, { type: "ack", seq })));
  }
  for (const [i, from] of viewers.entries()) {
    assert.equal(seen.get(from)!.length, i % 2 === 0 ? 65 : 3);
    assert.equal(manager["streamWatchers"].get(`stream-${from}`)!.lastAckedSeq, i % 2 === 0 ? 65 : 1);
  }
  await send(viewers[1]!, { type: "config", maxWidth: 640, quality: 45, fps: 10 });
  assert.equal(manager["streamWatchers"].get(`stream-${viewers[1]}`)!.maxWidth, 640);
  assert.equal(
    manager["streamWatchers"].get(`stream-${viewers[0]}`)!.maxWidth,
    2560,
    "the small viewer cannot resize the full viewer",
  );
  await Promise.all(viewers.map((from) => send(from, { type: "ack", seq: 3 })));
  assert.deepEqual(seen.get(viewers[1]!), [1, 2, 3, 65]);
  for (const from of viewers) host["stopStream"](`stream-${from}`);
  assert.equal(manager["streamWatchers"].size, 0);
});

test("early severe pressure scales the rendered width, not the viewport-independent limit", async (t) => {
  const { watch, emit, manager, page } = setup(t);
  page.viewportW = 1280;
  page.viewportDpr = 1;
  const viewer = watch("viewer");
  emit(1);
  await viewer.ack(1);
  for (let i = 2; i <= 9; i++) {
    emit(i);
    if (i === 5 || i === 9) await viewer.ack(viewer.sent.at(-1)!);
  }
  const w = manager["streamWatchers"].get("viewer")!;
  assert.ok(
    w.effectiveMaxWidth < 1280,
    `a 2560 request on a 1280 source must reduce actual pixels under pressure, got ${w.effectiveMaxWidth}`,
  );
  assert.ok(w.effectiveMaxWidth >= 960);
});

test("a resize cannot count backlog from the previous motion size as fresh losses", async (t) => {
  const { watch, emit, manager, page } = setup(t);
  page.viewportW = 1920;
  const viewer = watch("viewer");
  emit(1);
  await viewer.ack(1);
  for (let i = 2; i <= 9; i++) {
    emit(i);
    if (i === 5 || i === 9) await viewer.ack(viewer.sent.at(-1)!);
  }
  const w = manager["streamWatchers"].get("viewer")!;
  const first = w.effectiveMaxWidth;
  assert.ok(first > 960 && first < 1920);
  // Frames are still in transit at the old size. The new size hasn't reached the viewer.
  for (let i = 10; i <= 18; i++) emit(i);
  await viewer.ack(9);
  assert.equal(viewer.sent.at(-1), 18);
  await viewer.ack(18);
  for (let i = 19; i <= 22; i++) {
    emit(i);
    await viewer.ack(i);
  }
  assert.equal(w.effectiveMaxWidth, first);
  for (let i = 23; i <= 70; i++) {
    emit(i);
    if (i % 4 === 0) await viewer.ack(viewer.sent.at(-1)!);
  }
  assert.ok(w.effectiveMaxWidth < first, "sustained pressure on the new size must still adapt");
});

for (const initialAck of [1, 2])
  test(`initial ACK ${initialAck} delayed past the RTT history still enables bounded delivery`, async (t) => {
    const { watch, emit, manager } = setup(t);
    const viewer = watch("late");
    for (let i = 1; i <= 512; i++) emit(i);
    const w = manager["streamWatchers"].get("late")!;
    assert.ok(w.sentAtBySeq.size <= 32, "legacy history stays bounded");
    await viewer.ack(initialAck);
    for (let i = 513; i <= 4096; i++) emit(i);
    assert.equal(viewer.sent.length, 512, "the first real ACK cannot be forgotten under load");
    t.mock.timers.tick(400);
    assert.equal(viewer.sent.at(-1), 4096);
    assert.equal(w.sentAtBySeq.size, 2);
    await viewer.ack(4096);
    emit(4097);
    assert.equal(viewer.sent.at(-1), 4097);
  });

for (const years of [-1, 1]) {
  test(`a ${years} year wall-clock change cannot strand a reduced stream or create credits`, async (t) => {
    const { watch, emit, manager } = setup(t);
    const viewer = watch("clock");
    for (let i = 1; i <= 3; i++) {
      emit(i);
      t.mock.timers.tick(150);
      await viewer.ack(i);
    }
    const w = manager["streamWatchers"].get("clock")!;
    const reduced = w.effectiveQuality;
    assert.ok(reduced < w.quality);
    t.mock.timers.setTime(Date.UTC(2026 + years, 0, 1));
    emit(4);
    emit(5);
    emit(6);
    await viewer.ack(6);
    assert.equal(viewer.sent.at(-1), 5);
    await viewer.ack(5);
    assert.equal(viewer.sent.at(-1), 6);
    await viewer.ack(6);
    for (let i = 7; i <= 16; i++) {
      emit(i);
      await viewer.ack(i);
    }
    assert.ok(w.effectiveQuality > reduced && w.effectiveQuality <= w.quality);
  });
}
