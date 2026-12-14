import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listFiles, readFileSlice, resolveInside } from "../src/files.ts";
import { PortalManager } from "../src/portal/index.ts";
import { CdpSession } from "../src/portal/cdpBrowser.ts";
import { WebSocketServer } from "ws";

const HOSTD_ROOT = resolve(import.meta.dirname, "..");

test("BUG-HOSTD-PORTAL-PUMP-AND-CREDIT-01: window watcher fences duplicate config pumps with pumpGen, uses per-watcher sentAtBySeq credit, and keeps crisp ABR quality floor", () => {
  const src = readFileSync(resolve(HOSTD_ROOT, "src/portal/index.ts"), "utf8");

  // 1. Per-watcher generation counter prevents duplicate pump loops when config arrives mid-capture
  assert.match(src, /pumpGen\?:\s*number;/);
  assert.match(src, /const myGen = \(w\.pumpGen \?\? 0\) \+ 1;\s*w\.pumpGen = myGen;/);
  assert.match(src, /w\.pumpGen !== myGen/);

  // 2. Credit check uses per-watcher sentAtBySeq.size instead of global windowSeq subtraction
  assert.match(src, /if \(w\.hasAck && w\.sentAtBySeq\.size >= maxInflight\)/);
  assert.doesNotMatch(
    src,
    /w\.lastSentSeq - w\.lastAckedSeq >= maxInflight/,
    "must not subtract global windowSeq per viewer (causes multi-window starvation)",
  );

  // 3. Window ABR congestion floor never raises quality above requested/effective quality and recovers in 4 fast ACKs
  assert.match(src, /const ABR_WINDOW_MIN_QUALITY = 38;/);
  assert.match(src, /const floorQ = Math\.min\(w\.quality, w\.browser \? ABR_BROWSER_MIN_QUALITY : ABR_WINDOW_MIN_QUALITY\);/);
  assert.match(src, /const nextQ = Math\.min\(w\.effectiveQuality, Math\.max\(floorQ, w\.effectiveQuality - 8\)\);/);
  assert.match(src, /if \(w\.fastStreak >= 4 && canResize\)/);
});

const flushMicrotasks = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

test("BUG-HOSTD-PORTAL-ABR-STALE-CAPTURE-AND-POKE-01: slow ACKs never raise quality, stale captures never mutate reconfigured items, and input-poke respects cancel/reconfig", async (t) => {
  const start = Date.UTC(2026, 0, 1);

  const makeMockPortal = () => {
    const pm = Object.create(PortalManager.prototype) as PortalManager;
    const requests: Array<{
      id: string;
      opts: Record<string, unknown> | undefined;
      ok: (seq: number) => void;
      rej: (err: Error) => void;
    }> = [];
    const history: Array<[string, number]> = [];
    const mkFrame = (seq: number, id = "p") => ({
      seq,
      portalId: id,
      at: Date.now(),
      data: `sample-${seq}`,
      width: 1280,
      height: 768,
      mime: "image/jpeg" as const,
    });
    Object.assign(pm, {
      items: new Map([["p", { id: "p", title: "stub", kind: "window", windowId: "stub" }]]),
      streamWatchers: new Map(),
      pokeTimers: new Map(),
      inputMoveQueued: new Map(),
      capture: { injectInput: async () => {} },
      getControlEpoch: () => 0,
      ensureWindowDeltaWatcher() {},
      attachBrowserToWatcher() {},
      stopEgoPage() {},
      captureFrame: (id: string, opts?: Record<string, unknown>, isStale?: () => boolean) =>
        new Promise((res, rej) =>
          requests.push({
            id,
            opts,
            ok(seq: number) {
              if (isStale?.()) {
                res({ frame: null, item: null });
                return;
              }
              res({ frame: mkFrame(seq, id), nativeSeq: `n-${seq}` });
            },
            rej,
          }),
        ),
    });
    return {
      pm,
      requests,
      history,
      sub: (name = "s", o: Record<string, unknown> = {}) =>
        pm.subscribe(
          name,
          { portalId: "p", fps: 30, quality: 72, ...o },
          (ev) => {
            if (ev.kind === "portal_frame") history.push([name, ev.seq]);
          },
          name,
        ),
      ack: (seq: number, id = "s") => pm.sendInput("p", { type: "ack", seq }, id),
      cfg: (o: Record<string, unknown>, id = "s") => pm.sendInput("p", { type: "config", ...o }, id),
      poke: () => pm.sendInput("p", { type: "key", key: "a", action: "down" }, "s"),
    };
  };

  await t.test("smooth 60fps/1280/q54 degrades (never increases) under 5 slow 225ms ACKs and recovers on fast ACKs", async (st) => {
    st.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    const { sub, requests, ack } = makeMockPortal();
    const off = sub("s", { fps: 60, quality: 54, maxWidth: 1280 });
    for (let i = 0; i < 5; i += 1) {
      requests.at(-1)!.ok(i + 1);
      await flushMicrotasks();
      st.mock.timers.tick(225);
      await ack(i + 1);
    }
    requests.at(-1)!.ok(6);
    await flushMicrotasks();
    st.mock.timers.tick(16);
    const degradedQ = Number(requests.at(-1)!.opts?.quality);
    assert.ok(degradedQ < 54, `expected smooth q54 to degrade below 54 on slow ACKs, got ${degradedQ}`);
    assert.equal(degradedQ, 46);

    // Recover smoothly back to 54 after cooldown + 4 fast ACKs
    st.mock.timers.tick(4_100);
    for (let i = 0; i < 4; i += 1) {
      requests.at(-1)!.ok(10 + i);
      await flushMicrotasks();
      st.mock.timers.tick(6);
      await ack(10 + i);
      st.mock.timers.tick(16);
    }
    requests.at(-1)!.ok(20);
    await flushMicrotasks();
    st.mock.timers.tick(16);
    assert.equal(Number(requests.at(-1)!.opts?.quality), 54);
    off();
  });

  await t.test("requested quality 40 degrades cleanly to <= 40 under 3 slow 200ms ACKs (never jumps to 56)", async (st) => {
    st.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    const { sub, requests, ack } = makeMockPortal();
    const off = sub("s", { fps: 5, quality: 40 });
    for (let i = 0; i < 3; i += 1) {
      requests.at(-1)!.ok(i + 1);
      await flushMicrotasks();
      st.mock.timers.tick(200);
      await ack(i + 1);
    }
    requests.at(-1)!.ok(4);
    await flushMicrotasks();
    st.mock.timers.tick(200);
    const nextQ = Number(requests.at(-1)!.opts?.quality);
    off();
    assert.ok(nextQ <= 40, `requested quality 40 must never increase on slow ACKs, got ${nextQ}`);
  });

  await t.test("input-triggered capture held through unsubscribe or reconfiguration delivers zero stale frames", async (st) => {
    st.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    // Case A: unsubscribe while poke capture is in flight
    {
      const { sub, requests, history, poke } = makeMockPortal();
      const off = sub();
      await poke();
      st.mock.timers.tick(18);
      assert.equal(requests.length, 2);
      off();
      requests[1]!.ok(1);
      requests[0]!.ok(2);
      await flushMicrotasks();
      assert.deepEqual(history, []);
    }
    // Case B: config change while poke capture is in flight
    {
      const { sub, requests, history, poke, cfg } = makeMockPortal();
      const off = sub();
      await poke();
      st.mock.timers.tick(18);
      await cfg({ quality: 91 });
      assert.equal(requests.length, 3);
      requests[2]!.ok(1);
      await flushMicrotasks();
      requests[1]!.ok(2);
      await flushMicrotasks();
      off();
      assert.deepEqual(history, [["s", 1]]);
    }
  });

  await t.test("stale in-flight native captureWindow success or failure never mutates reconfigured item geometry or emits streamError", async (st) => {
    st.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    for (const staleFails of [false, true]) {
      const pm = Object.create(PortalManager.prototype) as PortalManager;
      const pendingCaps: Array<{
        opts: { maxWidth?: number } | undefined;
        resolve: (val: unknown) => void;
      }> = [];
      const events: string[] = [];
      const received: Array<[string, number | string | undefined]> = [];
      const item: Record<string, unknown> = { id: "p", title: "stub", kind: "window", windowId: "win-1" };
      Object.assign(pm, {
        items: new Map([["p", item]]),
        streamWatchers: new Map(),
        pokeTimers: new Map(),
        inputMoveQueued: new Map(),
        cuLastFrames: new Map(),
        geometryEpochByPortal: new Map(),
        windowSeq: 0,
        deps: {
          onPortalEvent: (ev: { kind: string }) => {
            events.push(ev.kind);
          },
        },
        capture: {
          captureWindow: (_winId: string, opts?: { maxWidth?: number }) =>
            new Promise((resolve) => pendingCaps.push({ opts, resolve })),
          checkPermissionNote: async () => "synthetic stale capture failure",
        },
        ensureWindowDeltaWatcher() {},
        attachBrowserToWatcher() {},
        stopEgoPage() {},
      });
      const off = pm.subscribe(
        "s",
        { portalId: "p", fps: 30, maxWidth: 1280, quality: 72 },
        (ev) => {
          if (ev.kind === "portal_frame") received.push([ev.kind, ev.width]);
          if (ev.kind === "portal_event") received.push([ev.kind, ev.item?.streamError]);
        },
        "s",
      );
      await flushMicrotasks();
      assert.equal(pendingCaps.length, 1);

      // Reconfigure to 1600 while first 1280 capture is still in flight
      await pm.sendInput("p", { type: "config", maxWidth: 1600 }, "s");
      await flushMicrotasks();
      assert.equal(pendingCaps.length, 2);

      // Newer 1600 capture resolves first
      pendingCaps[1]!.resolve({ mime: "image/jpeg", data: "new1600", width: 1600, height: 900 });
      await flushMicrotasks();
      assert.equal(item.width, 1600);
      assert.equal(item.streamError, undefined);

      // Stale 1280 capture resolves late (either old dimensions or failure null)
      pendingCaps[0]!.resolve(staleFails ? null : { mime: "image/jpeg", data: "old1280", width: 1280, height: 720 });
      await flushMicrotasks();
      off();

      assert.equal(item.width, 1600, `stale capture (fail=${staleFails}) must not clobber item.width back to 1280`);
      assert.equal(item.streamError, undefined, `stale capture (fail=${staleFails}) must not set streamError`);
      assert.deepEqual(events, [], `stale capture (fail=${staleFails}) must not emit portal_event`);
      assert.deepEqual(received, [["portal_frame", 1600]]);
    }
  });
});

test("BUG-HOSTD-PORTAL-FIVE-STALE-EDGE-GUARDS-01: OpenCU A->B window switch, Android cancel/config, Browser initial capture, shared poke lead config, and EGO quality upgrade", async (t) => {
  const start = Date.UTC(2026, 0, 1);

  await t.test("1) OpenCU native window A->B switch drops in-flight A capture without stamping B geometryEpoch", async (st) => {
    st.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    const pm = Object.create(PortalManager.prototype) as PortalManager;
    const pendingCaps: Array<{ winId: string; resolve: (val: unknown) => void }> = [];
    const frames: Array<{ width: number; geometryEpoch?: number }> = [];
    const item: Record<string, unknown> = {
      id: "ptl-cu-s1",
      title: "old",
      kind: "window",
      windowId: "win-A",
      geometryEpoch: 1,
      computerUse: { sessionId: "s1", platform: "macos", ownership: "agent" },
    };
    Object.assign(pm, {
      items: new Map([["ptl-cu-s1", item]]),
      streamWatchers: new Map(),
      pokeTimers: new Map(),
      inputMoveQueued: new Map(),
      cuLastFrames: new Map(),
      geometryEpochByPortal: new Map([["ptl-cu-s1", 1]]),
      controlEpochByPortal: new Map([["ptl-cu-s1", 1]]),
      portalConfigEpochByPortal: new Map(),
      windowSeq: 0,
      deps: { onPortalEvent() {} },
      capture: {
        captureWindow: (winId: string) => new Promise((resolve) => pendingCaps.push({ winId, resolve })),
        checkPermissionNote: async () => null,
      },
      ensureWindowDeltaWatcher() {},
      attachBrowserToWatcher() {},
      stopEgoPage() {},
    });

    const off = pm.subscribe(
      "s",
      { portalId: "ptl-cu-s1", fps: 30, maxWidth: 1280, quality: 72 },
      (ev) => {
        if (ev.kind === "portal_frame") frames.push({ width: ev.width, geometryEpoch: ev.geometryEpoch });
      },
      "s",
    );
    await flushMicrotasks();
    assert.equal(pendingCaps.length, 1);
    assert.equal(pendingCaps[0]!.winId, "win-A");

    // In-place window switch A -> B + bumpGeometryEpoch (mirrors onSessionChanged)
    item.windowId = "win-B";
    (pm as unknown as { bumpGeometryEpoch: (id: string) => number }).bumpGeometryEpoch("ptl-cu-s1");
    assert.equal(item.geometryEpoch, 2);

    // Late A capture resolves -> MUST be dropped cleanly (zero frame, zero width mutation)
    pendingCaps[0]!.resolve({ mime: "image/jpeg", data: "old-A", width: 1280, height: 720 });
    await flushMicrotasks();
    off();
    assert.deepEqual(frames, []);
    assert.equal(item.width, undefined);
  });

  await t.test("2) Android capture respects unsubscribe and config change without mutating item/cache", async (st) => {
    st.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    const makeAndroidPortal = () => {
      const pm = Object.create(PortalManager.prototype) as PortalManager;
      const pending: Array<(val: unknown) => void> = [];
      const frames: Array<[string, number]> = [];
      const item: Record<string, unknown> = {
        id: "p-and",
        title: "initial",
        kind: "window",
        computerUse: { sessionId: "and-1", platform: "android", ownership: "agent" },
      };
      const cuLastFrames = new Map<string, unknown>();
      Object.assign(pm, {
        items: new Map([["p-and", item]]),
        streamWatchers: new Map(),
        pokeTimers: new Map(),
        inputMoveQueued: new Map(),
        cuLastFrames,
        geometryEpochByPortal: new Map(),
        portalConfigEpochByPortal: new Map(),
        windowSeq: 0,
        deps: { onPortalEvent() {} },
        computerUseEngine: {
          captureAndroidFrame: () => new Promise((resolve) => pending.push(resolve)),
        },
        ensureWindowDeltaWatcher() {},
        attachBrowserToWatcher() {},
        stopEgoPage() {},
      });
      return { pm, pending, frames, item, cuLastFrames };
    };

    // Case A: unsubscribe while Android capture is in flight
    {
      const { pm, pending, frames, item, cuLastFrames } = makeAndroidPortal();
      const off = pm.subscribe(
        "s",
        { portalId: "p-and", fps: 30, maxWidth: 1280 },
        (ev) => {
          if (ev.kind === "portal_frame") frames.push(["s", ev.width]);
        },
        "s",
      );
      await flushMicrotasks();
      assert.equal(pending.length, 1);
      off();
      pending[0]!({ mime: "image/jpeg", data: "old-1", width: 1280, height: 720, at: Date.now() });
      await flushMicrotasks();
      assert.equal(item.width, undefined);
      assert.equal(cuLastFrames.size, 0);
      assert.deepEqual(frames, []);
    }

    // Case B: config 1280 -> 1600 while old Android capture is in flight
    {
      const { pm, pending, frames, item, cuLastFrames } = makeAndroidPortal();
      const off = pm.subscribe(
        "s",
        { portalId: "p-and", fps: 30, maxWidth: 1280 },
        (ev) => {
          if (ev.kind === "portal_frame") frames.push(["s", ev.width]);
        },
        "s",
      );
      await flushMicrotasks();
      await pm.sendInput("p-and", { type: "config", maxWidth: 1600 }, "s");
      await flushMicrotasks();
      assert.equal(pending.length, 2);
      pending[1]!({ mime: "image/jpeg", data: "new-1600", width: 1600, height: 900, at: Date.now() });
      await flushMicrotasks();
      pending[0]!({ mime: "image/jpeg", data: "old-1280", width: 1280, height: 720, at: Date.now() });
      await flushMicrotasks();
      off();
      assert.equal(item.width, 1600);
      assert.equal((cuLastFrames.get("p-and") as { data?: string })?.data, "new-1600");
      assert.deepEqual(frames, [["s", 1600]]);
    }
  });

  await t.test("3) Browser initialCaptureTimer respects unsubscribe, config, and newer live frame without overwriting metadata", async (st) => {
    st.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    for (const scenario of ["cancel", "config", "live"] as const) {
      const pm = Object.create(PortalManager.prototype) as PortalManager;
      const pendingOnce: Array<(val: unknown) => void> = [];
      let latestFrame: { seq: number; width: number } | null = null;
      const frames: Array<number> = [];
      const item: Record<string, unknown> = {
        id: "p-br",
        title: "initial",
        kind: "browser",
      };
      const sess = {
        getLatestFrame: () => latestFrame,
        captureOnce: () => new Promise((resolve) => pendingOnce.push(resolve)),
      };
      Object.assign(pm, {
        items: new Map([["p-br", item]]),
        streamWatchers: new Map(),
        pokeTimers: new Map(),
        portalConfigEpochByPortal: new Map(),
        windowSeq: 0,
        deps: { onPortalEvent() {} },
        resolveBrowserSession: () => sess,
        bindBrowserFrame: (_pid: string, _s: unknown, raw: { width: number; height: number; title?: string }) => ({
          portalId: "p-br",
          seq: ++(pm as unknown as { windowSeq: number }).windowSeq,
          mime: "image/jpeg",
          data: "img",
          width: raw.width,
          height: raw.height,
          title: raw.title,
          at: Date.now(),
        }),
        syncItemStreamError() {},
        syncBestBrowserScreencastConfig() {},
        ensureWindowDeltaWatcher() {},
        attachBrowserToWatcher() {},
        stopEgoPage() {},
      });
      const off = pm.subscribe(
        "s",
        { portalId: "p-br", fps: 30, maxWidth: 1280 },
        (ev) => {
          if (ev.kind === "portal_frame") frames.push(ev.width);
        },
        "s",
      );
      st.mock.timers.tick(250);
      await flushMicrotasks();
      assert.equal(pendingOnce.length, 1);

      if (scenario === "cancel") {
        off();
      } else if (scenario === "config") {
        await pm.sendInput("p-br", { type: "config", maxWidth: 1600 }, "s");
        await flushMicrotasks();
      } else {
        latestFrame = { seq: 2, width: 1600 };
        item.width = 1600;
        item.title = "fresh";
      }

      pendingOnce[0]!({ width: 1280, height: 720, title: "old" });
      await flushMicrotasks();
      off();
      if (scenario === "live") {
        assert.equal(item.title, "fresh");
        assert.equal(item.width, 1600);
      } else {
        assert.equal(item.title, "initial", `scenario=${scenario} must not overwrite item.title with stale "old"`);
        assert.equal(item.width, undefined, `scenario=${scenario} must not overwrite item.width with stale 1280`);
      }
      assert.deepEqual(frames, []);
    }
  });

  await t.test("4) Shared scheduleInputPoke drops stale lead capture after lead reconfigures & delayed pre-unsubscribe input triggers zero captures", async (st) => {
    st.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    const pm = Object.create(PortalManager.prototype) as PortalManager;
    const pendingCaps: Array<{ opts: { maxWidth?: number } | undefined; resolve: (val: unknown) => void }> = [];
    const frames: Array<[string, number]> = [];
    const item: Record<string, unknown> = { id: "p-sh", title: "initial", kind: "window", windowId: "win-1" };
    let resolveInject!: () => void;
    Object.assign(pm, {
      items: new Map([["p-sh", item]]),
      streamWatchers: new Map(),
      pokeTimers: new Map(),
      inputMoveQueued: new Map(),
      inputMoveInFlight: new Set(),
      cuLastFrames: new Map(),
      geometryEpochByPortal: new Map(),
      controlEpochByPortal: new Map(),
      portalConfigEpochByPortal: new Map(),
      windowSeq: 0,
      deps: { onPortalEvent() {} },
      capture: {
        injectInput: () => new Promise<void>((r) => { resolveInject = r; }),
        captureWindow: (_w: string, opts?: { maxWidth?: number }) =>
          new Promise((resolve) => pendingCaps.push({ opts, resolve })),
        checkPermissionNote: async () => null,
      },
      ensureWindowDeltaWatcher() {},
      attachBrowserToWatcher() {},
      stopEgoPage() {},
    });

    const offLead = pm.subscribe(
      "s",
      { portalId: "p-sh", fps: 30, maxWidth: 1280 },
      (ev) => {
        if (ev.kind === "portal_frame") frames.push(["s", ev.width]);
      },
      "s",
    );
    const offOther = pm.subscribe(
      "other",
      { portalId: "p-sh", fps: 30, maxWidth: 1280 },
      (ev) => {
        if (ev.kind === "portal_frame") frames.push(["other", ev.width]);
      },
      "other",
    );
    await flushMicrotasks();

    // Trigger input poke while both s and other are subscribed
    const inputPromise = pm.sendInput("p-sh", { type: "key", key: "a", action: "down" }, "s");
    resolveInject();
    await inputPromise;
    st.mock.timers.tick(18);
    await flushMicrotasks();
    const pokeCapIdx = pendingCaps.length - 1;

    // Lead watcher s reconfigures to 1600 and delivers 1600
    await pm.sendInput("p-sh", { type: "config", maxWidth: 1600 }, "s");
    await flushMicrotasks();
    pendingCaps.at(-1)!.resolve({ mime: "image/jpeg", data: "new1600", width: 1600, height: 900 });
    await flushMicrotasks();
    assert.equal(item.width, 1600);

    // Late shared poke capture resolves with old 1280 -> MUST NOT clobber item.width back to 1280
    pendingCaps[pokeCapIdx]!.resolve({ mime: "image/jpeg", data: "poke1280", width: 1280, height: 720 });
    await flushMicrotasks();
    assert.equal(item.width, 1600);
    assert.deepEqual(frames, [["s", 1600]]);

    // Delayed input that finishes AFTER all watchers unsubscribe must trigger 0 extra captures
    const beforeCaps = pendingCaps.length;
    const delayedInput = pm.sendInput("p-sh", { type: "key", key: "b", action: "down" }, "s");
    offLead();
    offOther();
    resolveInject();
    await delayedInput;
    st.mock.timers.tick(50);
    await flushMicrotasks();
    assert.equal(pendingCaps.length, beforeCaps, "delayed input resolving after unsubscribe must trigger 0 captures");
  });

  await t.test("5) EGO serialized queue respects real egoPage.ts single-flight contract: q90 waits for q54 without tearing down reader, drops q54, then captures q90", async (st) => {
    st.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    const pm = Object.create(PortalManager.prototype) as PortalManager;
    const requestedQualities: number[] = [];
    const pendingReads: Array<(val: unknown) => void> = [];
    const frames: Array<[string, number]> = [];
    let inFlightCount = 0;
    let maxConcurrent = 0;
    let stops = 0;
    let closed = false;
    const item: Record<string, unknown> = {
      id: "p-ego",
      agentKey: "h/hc:a",
      title: "initial",
      kind: "window",
      egoSpace: { pagePreview: true, spaceId: 41, pageLabel: "main", serverName: "srv" },
    };
    Object.assign(pm, {
      items: new Map([["p-ego", item]]),
      streamWatchers: new Map(),
      pokeTimers: new Map(),
      egoPages: new Map(),
      egoBindings: new Map([
        [
          "h/hc:a",
          {
            agentKey: "h/hc:a",
            portalId: "p-ego",
            taskId: "t1",
            spaceId: 41,
            pageLabel: "main",
            serverName: "srv",
            updatedAt: start,
          },
        ],
      ]),
      portalConfigEpochByPortal: new Map(),
      windowSeq: 0,
      deps: {
        onPortalEvent() {},
        openEgoPage: () => ({
          stop() {
            stops += 1;
            closed = true;
          },
          get closed() {
            return closed;
          },
          read: (q: number) => {
            // Mirrors real egoPage.ts:190 single-flight contract: competing read returns null immediately!
            if (closed || inFlightCount > 0) return Promise.resolve(null);
            inFlightCount += 1;
            maxConcurrent = Math.max(maxConcurrent, inFlightCount);
            requestedQualities.push(q);
            return new Promise((resolve) =>
              pendingReads.push((val) => {
                inFlightCount -= 1;
                resolve(val);
              }),
            );
          },
        }),
      },
      ensureWindowDeltaWatcher() {},
      attachBrowserToWatcher() {},
      stopEgoPage() {
        stops += 1;
      },
    });

    const off = pm.subscribe(
      "s",
      { portalId: "p-ego", fps: 10, quality: 54 },
      (ev) => {
        if (ev.kind === "portal_frame") frames.push(["s", ev.width]);
      },
      "s",
    );
    await flushMicrotasks();
    assert.deepEqual(requestedQualities, [54]);

    // Reconfigure to quality 90 while q54 read is still pending — MUST serialize (no concurrent read!)
    await pm.sendInput("p-ego", { type: "config", quality: 90 }, "s");
    await flushMicrotasks();
    assert.deepEqual(requestedQualities, [54], "must not fire a competing concurrent read() against real egoPage.ts");
    assert.equal(stops, 0, "must never tear down healthy egoPage reader");

    // Stale q54 read settles -> MUST be dropped cleanly AND immediately trigger serialized q90 read
    pendingReads[0]!({ width: 1280, height: 720, data: "old-q54" });
    await flushMicrotasks();
    assert.equal(item.width, undefined, "superseded q54 must not mutate item.width");
    assert.deepEqual(frames, [], "superseded q54 must not be emitted");
    assert.deepEqual(requestedQualities, [54, 90], "serialized follow-up q90 read must launch right after q54 settles");
    assert.equal(maxConcurrent, 1, "real egoPage reader must never observe >1 concurrent read");
    assert.equal(stops, 0);

    // Fresh q90 read resolves -> updates item.width and delivers crisp q90 frame
    pendingReads[1]!({ width: 1600, height: 900, data: "new-q90" });
    await flushMicrotasks();
    off();
    assert.equal(item.width, 1600);
    assert.deepEqual(frames, [["s", 1600]]);
  });

  await t.test("5b) EGO concurrent Q54 + Q90 viewers share serialized highest quality continuously with 0 open/stop churn and 0 starvation", async (st) => {
    st.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    const pm = Object.create(PortalManager.prototype) as PortalManager;
    const requestedQualities: number[] = [];
    const pendingReads: Array<(val: unknown) => void> = [];
    const framesA: number[] = [];
    const framesB: number[] = [];
    let opens = 0;
    let stops = 0;
    let inFlight = 0;
    let maxConcurrent = 0;
    const item: Record<string, unknown> = {
      id: "p-ego-dual",
      agentKey: "h/hc:a",
      title: "initial",
      kind: "window",
      egoSpace: { pagePreview: true, spaceId: 41, pageLabel: "main", serverName: "srv" },
    };
    Object.assign(pm, {
      items: new Map([["p-ego-dual", item]]),
      streamWatchers: new Map(),
      pokeTimers: new Map(),
      egoPages: new Map(),
      egoBindings: new Map([
        [
          "h/hc:a",
          {
            agentKey: "h/hc:a",
            portalId: "p-ego-dual",
            taskId: "t1",
            spaceId: 41,
            pageLabel: "main",
            serverName: "srv",
            updatedAt: start,
          },
        ],
      ]),
      portalConfigEpochByPortal: new Map(),
      windowSeq: 0,
      deps: {
        onPortalEvent() {},
        openEgoPage: () => {
          opens += 1;
          return {
            stop() {
              stops += 1;
            },
            closed: false,
            read: (q: number) => {
              if (inFlight > 0) return Promise.resolve(null);
              inFlight += 1;
              maxConcurrent = Math.max(maxConcurrent, inFlight);
              requestedQualities.push(q);
              return new Promise((resolve) =>
                pendingReads.push((val) => {
                  inFlight -= 1;
                  resolve(val);
                }),
              );
            },
          };
        },
      },
      ensureWindowDeltaWatcher() {},
      attachBrowserToWatcher() {},
      stopEgoPage() {
        stops += 1;
      },
    });

    // Viewer A subscribes at Q54; Viewer B joins concurrently at Q90
    const offA = pm.subscribe(
      "a",
      { portalId: "p-ego-dual", fps: 10, quality: 54 },
      (ev) => {
        if (ev.kind === "portal_frame") framesA.push(ev.seq);
      },
      "a",
    );
    await flushMicrotasks();
    const offB = pm.subscribe(
      "b",
      { portalId: "p-ego-dual", fps: 10, quality: 90 },
      (ev) => {
        if (ev.kind === "portal_frame") framesB.push(ev.seq);
      },
      "b",
    );
    await flushMicrotasks();
    assert.equal(opens, 1);
    assert.equal(stops, 0);
    assert.deepEqual(requestedQualities, [54]);

    // Cycle 1: Q54 finishes for live Viewer A -> immediately triggers serialized Q90 for Viewer B
    pendingReads[0]!({ width: 1280, height: 720, data: "f1" });
    await flushMicrotasks();
    assert.equal(framesA.length, 1);
    assert.deepEqual(requestedQualities, [54, 90]);
    pendingReads[1]!({ width: 1600, height: 900, data: "f2" });
    await flushMicrotasks();
    assert.equal(framesB.length, 1);

    // Cycle 2: Both A and B tick -> share single serialized Q90 read, BOTH get frame f3 with 0 churn!
    st.mock.timers.tick(100);
    await flushMicrotasks();
    assert.deepEqual(requestedQualities, [54, 90, 90]);
    pendingReads[2]!({ width: 1600, height: 900, data: "f3" });
    await flushMicrotasks();

    offA();
    offB();
    assert.ok(framesA.length >= 2, `Viewer A must keep receiving frames continuously, got ${framesA.length}`);
    assert.ok(framesB.length >= 2, `Viewer B must keep receiving frames continuously, got ${framesB.length}`);
    assert.equal(maxConcurrent, 1, "must never call egoPage reader concurrently");
    assert.equal(opens, 1, "must open egoPage reader exactly once (0 churn)");
    assert.equal(stops, 1, "only final unsubscribe stops the reader");
  });

  await t.test("6) Real CdpSession.captureOnce never publishes stale OLD screenshot over newer live screencast, config q90, or replaced viewer", async () => {
    const startMockCdp = async () => {
      const captureQueue: Array<{
        id: number;
        quality?: number;
        reply: (data: string) => void;
      }> = [];
      let activeWs: import("ws").WebSocket | null = null;
      const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      await new Promise<void>((resolve) => wss.once("listening", resolve));
      const addr = wss.address() as { port: number };
      wss.on("connection", (ws) => {
        activeWs = ws;
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
          if (msg.method === "Page.captureScreenshot") {
            captureQueue.push({
              id: msg.id,
              quality: typeof msg.params?.quality === "number" ? msg.params.quality : undefined,
              reply: (data: string) => {
                ws.send(JSON.stringify({ id: msg.id, result: { data } }));
              },
            });
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        });
      });
      return {
        wsUrl: `ws://127.0.0.1:${addr.port}`,
        captureQueue,
        pushScreencastFrame: (data: string, sessionId = 1) => {
          activeWs?.send(
            JSON.stringify({
              method: "Page.screencastFrame",
              params: {
                data,
                sessionId,
                metadata: { deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 1, timestamp: Date.now() / 1000 },
              },
            }),
          );
        },
        close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
      };
    };

    const waitFor = async (cond: () => boolean, timeoutMs = 2000) => {
      const end = Date.now() + timeoutMs;
      while (!cond()) {
        if (Date.now() > end) throw new Error("waitFor timeout");
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    // Scenario A: live Page.screencastFrame (NEW seq=1) overtakes slow captureOnce (OLD) -> OLD must NOT publish seq=2!
    {
      const srv = await startMockCdp();
      const sess = new CdpSession("ptl-cdp-a", "tgt-a", "https://example.com");
      try {
        await sess.connect(srv.wsUrl, { skipInitialNavigate: true });
        const seen: Array<{ seq: number; data: string }> = [];
        const off = sess.onFrame((f) => seen.push({ seq: f.seq, data: f.data }));
        const oldCap = sess.captureOnce(true, 54);
        await waitFor(() => srv.captureQueue.length === 1);
        assert.equal(srv.captureQueue[0]!.quality, 54);

        const newB64 = Buffer.from("NEW-LIVE-FRAME").toString("base64");
        const oldB64 = Buffer.from("OLD-STALE-SHOT").toString("base64");
        srv.pushScreencastFrame(newB64, 1);
        await waitFor(() => seen.length === 1);
        assert.equal(seen[0]!.seq, 1);
        assert.equal(seen[0]!.data, newB64);

        srv.captureQueue[0]!.reply(oldB64);
        const res = await oldCap;
        await new Promise((r) => setTimeout(r, 20));
        off();
        assert.equal(seen.length, 1, "stale captureOnce must NEVER emit OLD seq=2 over NEW seq=1");
        assert.equal(res?.data, newB64);
        assert.equal(sess.getLatestFrame()?.data, newB64);
      } finally {
        sess.close();
        await srv.close();
      }
    }

    // Scenario B: updateScreencastConfig(q90) while q54 captureOnce is in flight -> drops q54, runs q90!
    {
      const srv = await startMockCdp();
      const sess = new CdpSession("ptl-cdp-b", "tgt-b", "https://example.com");
      try {
        await sess.connect(srv.wsUrl, { skipInitialNavigate: true });
        await sess.updateScreencastConfig({ quality: 54, maxWidth: 1280 });
        const seen: Array<{ seq: number; data: string }> = [];
        const off = sess.onFrame((f) => seen.push({ seq: f.seq, data: f.data }));

        const cap54 = sess.captureOnce(true);
        await waitFor(() => srv.captureQueue.length === 1);
        assert.equal(srv.captureQueue[0]!.quality, 54);

        await sess.updateScreencastConfig({ quality: 90, maxWidth: 1600 });
        const cap90 = sess.captureOnce(true);

        const old54 = Buffer.from("OLD-Q54").toString("base64");
        const new90 = Buffer.from("NEW-Q90").toString("base64");
        srv.captureQueue[0]!.reply(old54);
        await cap54;
        await waitFor(() => srv.captureQueue.length === 2);
        assert.equal(srv.captureQueue[1]!.quality, 90);
        assert.equal(seen.length, 0, "superseded q54 screenshot must not publish after config changed to q90");

        srv.captureQueue[1]!.reply(new90);
        const res90 = await cap90;
        off();
        assert.equal(res90?.data, new90);
        assert.deepEqual(
          seen.map((s) => s.data),
          [new90],
        );
      } finally {
        sess.close();
        await srv.close();
      }
    }

    // Scenario C: viewer unsubscribe / replacement while captureOnce is in flight -> old screenshot suppressed
    // AND Scenario D: replacement viewer requesting same-quality Q54 enqueues a fresh 2nd screenshot (never starves on doomed gen-1 promise)!
    {
      const srv = await startMockCdp();
      const sess = new CdpSession("ptl-cdp-c", "tgt-c", "https://example.com");
      try {
        await sess.connect(srv.wsUrl, { skipInitialNavigate: true });
        const seenOld: string[] = [];
        const seenNew: string[] = [];
        const offOld = sess.onFrame((f) => seenOld.push(f.data));
        const capOld = sess.captureOnce(true, 54);
        await waitFor(() => srv.captureQueue.length === 1);

        offOld();
        const offNew = sess.onFrame((f) => seenNew.push(f.data));
        // Replacement viewer (gen=3) requests same quality 54 while gen-1 capture is still in flight
        const capNew = sess.captureOnce(true, 54);

        const oldB64 = Buffer.from("OLD-VIEWER-SHOT").toString("base64");
        const newB64 = Buffer.from("NEW-REPLACEMENT-SHOT").toString("base64");
        srv.captureQueue[0]!.reply(oldB64);
        await capOld;
        await waitFor(() => srv.captureQueue.length === 2);
        assert.deepEqual(seenOld, []);
        assert.deepEqual(seenNew, [], "stale gen-1 screenshot must not publish to replacement viewer");

        srv.captureQueue[1]!.reply(newB64);
        const resNew = await capNew;
        offNew();
        assert.equal(resNew?.data, newB64);
        assert.deepEqual(seenNew, [newB64], "replacement viewer must receive its own fresh 2nd screenshot");
        assert.equal(sess.getLatestFrame()?.data, newB64);
      } finally {
        sess.close();
        await srv.close();
      }
    }
  });
});

test("BUG-HOSTD-QUOTA-PARTIAL-WINDOW-01: Codex partial WHAM response preserves same-account missing window bars as stale without dropping them", () => {
  const usageSrc = readFileSync(resolve(HOSTD_ROOT, "src/usage.ts"), "utf8");
  assert.match(usageSrc, /const presentKeys = new Set\(rawBars\.map\(barKey\)\);/);
  assert.match(
    usageSrc,
    /!auth\.accountLabel \|\| !b\.account \|\| b\.account === auth\.accountLabel/,
    "partial-window retention must enforce same-account isolation",
  );
  assert.match(usageSrc, /missingPrev\.length > 0 \? \[\.\.\.rawBars, \.\.\.missingPrev\] : rawBars/);
});

test("BUG-HOSTD-FILES-HOST-LEVEL-01: host-level files.list and files.read work without agent while strictly enforcing privateDirs and credential boundaries", async () => {
  const dir = await realpath(mkdtempSync(join(tmpdir(), "pocket-host-files-0328-")));
  const outsideDir = await realpath(mkdtempSync(join(tmpdir(), "pocket-host-files-outside-0328-")));
  const outsideFile = join(outsideDir, "outside-secret.txt");
  const privateDir = join(dir, "pocket-config");
  mkdirSync(privateDir, { recursive: true });
  writeFileSync(join(dir, "tasks.md"), "# 排期清单\n1. 修复复制卡顿\n2. 补齐日历批量录入\n", "utf8");
  writeFileSync(join(dir, ".env"), "SECRET=topsecret", "utf8");
  writeFileSync(join(privateDir, "hostd.json"), "{\"token\":\"secret\"}", "utf8");
  writeFileSync(outsideFile, "outside-root", "utf8");

  const opts = { privateDirs: [privateDir], extraRoots: [dir] };
  try {
    // 1. Safe cwd validation + directory listing + file reading
    const safeRoot = (await resolveInside(dir, dir, opts)).real;
    const listed = await listFiles(safeRoot, {}, opts);
    assert.ok(listed.entries.some((e) => e.name === "tasks.md"), "should list normal text files");
    const readRes = await readFileSlice(safeRoot, { path: "tasks.md", offset: 0, maxBytes: 4096 }, opts);
    assert.equal(readRes.binary, false);
    assert.match(readRes.text ?? "", /补齐日历批量录入/);

    // 2. Private credential files & herdr-pocket config dirs MUST still be strictly forbidden
    await assert.rejects(
      readFileSlice(safeRoot, { path: ".env" }, opts),
      (e: Error & { code?: string }) => e.code === "forbidden",
    );
    await assert.rejects(
      readFileSlice(safeRoot, { path: join(privateDir, "hostd.json") }, opts),
      (e: Error & { code?: string }) => e.code === "forbidden",
    );
    await assert.rejects(
      resolveInside(safeRoot, outsideFile, opts),
      (e: Error & { code?: string }) => e.code === "forbidden",
    );

    // 3. host.ts wires host-level branch when agent is omitted
    const hostSrc = readFileSync(resolve(HOSTD_ROOT, "src/host.ts"), "utf8");
    assert.match(hostSrc, /files\.list host/);
    assert.match(hostSrc, /files\.read host/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});
