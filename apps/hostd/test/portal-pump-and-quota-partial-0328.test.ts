import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listFiles, readFileSlice, resolveInside } from "../src/files.ts";
import { PortalManager } from "../src/portal/index.ts";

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
