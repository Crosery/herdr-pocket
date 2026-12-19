import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { AiBrowserEngine, MAX_BROWSER_BATCH_ACTIONS } from "../src/aiBrowserEngine.ts";
import {
  CdpSession,
  KEY_HOLD_REPEAT_INTERVAL_MS,
  parseCdpKeyChord,
  releaseAllHeldInputs,
} from "../src/portal/cdpBrowser.ts";
import {
  coerceFiniteNumber,
  executePluginTool,
  normalizeBrowserBatchActions,
  pluginToolDefs,
  type PluginExecDeps,
} from "../../relay/src/assistant/plugins.ts";
import { encodeRgbaToPng } from "../src/visualGrounding.ts";

const SOLID_PNG_DIM = 32;
const DEMO_URL = "https://arena.example.test/stage";
const DEMO_URL_NEXT = "https://arena.example.test/stage-2";

function makeSolidPngBase64(r: number, g: number, b: number): string {
  const rgba = new Uint8Array(SOLID_PNG_DIM * SOLID_PNG_DIM * 4);
  for (let i = 0; i < SOLID_PNG_DIM * SOLID_PNG_DIM; i += 1) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return encodeRgbaToPng(rgba, SOLID_PNG_DIM, SOLID_PNG_DIM).toString("base64");
}

function makeFakeJpegBase64(): string {
  // Minimal valid JPEG SOI/EOI markers so base64 begins with "/9j/".
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]).toString("base64");
}

function makeMockBrowserFixture(opts?: {
  viewportW?: number;
  viewportH?: number;
  authGateOnSecondCall?: boolean;
}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let evalCount = 0;
  let authGateChecks = 0;
  let captureOnceCalls = 0;
  let sceneColor: [number, number, number] = [24, 32, 48];
  const heldKeys = new Set<string>();
  const heldButtons = new Set<"left" | "right" | "middle">();
  let releasedAllCount = 0;

  const sess = {
    url: DEMO_URL,
    title: "Arena Canvas",
    viewportW: opts?.viewportW ?? 1280,
    viewportH: opts?.viewportH ?? 720,
    closed: false,
    getDialog: () => null,
    getNetworkSeq: () => 0,
    getNetworkSinceSeq: () => [],
    getPageEvents: () => [],
    getFrameSeq: () => 1,
    hasActiveWatchers: () => false,
    refreshNavState: async () => {
      calls.push({ method: "refreshNavState", args: [] });
    },
    captureOnce: async () => {
      captureOnceCalls += 1;
      calls.push({ method: "captureOnce", args: [] });
    },
    captureScreenshot: async (shotOpts?: { format?: "png" | "jpeg"; quality?: number }) => {
      calls.push({ method: "captureScreenshot", args: [shotOpts] });
      if (shotOpts?.format === "jpeg") return makeFakeJpegBase64();
      return makeSolidPngBase64(sceneColor[0], sceneColor[1], sceneColor[2]);
    },
    capturePng: async () => {
      calls.push({ method: "capturePng", args: [] });
      return makeSolidPngBase64(sceneColor[0], sceneColor[1], sceneColor[2]);
    },
    setCursorOverlay: () => undefined,
    navigateTo: async (url: string) => {
      calls.push({ method: "navigateTo", args: [url] });
      sess.url = url;
      return { url, title: `Title ${url}` };
    },
    hoverPoint: async (x: number, y: number) => {
      calls.push({ method: "hoverPoint", args: [x, y] });
    },
    clickPoint: async (x: number, y: number, clickOpts?: unknown) => {
      calls.push({ method: "clickPoint", args: [x, y, clickOpts] });
      sceneColor = [220, 64, 96];
    },
    dragPoints: async (x1: number, y1: number, x2: number, y2: number, steps?: number, dragOpts?: unknown) => {
      calls.push({ method: "dragPoints", args: [x1, y1, x2, y2, steps, dragOpts] });
      sceneColor = [48, 200, 120];
    },
    wheelAt: async (x: number, y: number, dx: number, dy: number) => {
      calls.push({ method: "wheelAt", args: [x, y, dx, dy] });
    },
    pressKey: async (chord: string) => {
      calls.push({ method: "pressKey", args: [chord] });
    },
    holdKeys: async (chords: string[], holdMs: number) => {
      calls.push({ method: "holdKeys", args: [chords, holdMs] });
      sceneColor = [240, 180, 40];
    },
    keyHalf: async (kind: "down" | "up", chord: string) => {
      calls.push({ method: "keyHalf", args: [kind, chord] });
      if (kind === "down") heldKeys.add(chord);
      else heldKeys.delete(chord);
    },
    mouseButton: async (kind: "down" | "up", x: number, y: number, button: "left" | "right" | "middle" = "left") => {
      calls.push({ method: "mouseButton", args: [kind, x, y, button] });
      if (kind === "down") heldButtons.add(button);
      else heldButtons.delete(button);
    },
    releaseAllHeldInputs: async () => {
      releasedAllCount += 1;
      const releasedKeys = [...heldKeys];
      const releasedMouseButtons = [...heldButtons];
      heldKeys.clear();
      heldButtons.clear();
      calls.push({ method: "releaseAllHeldInputs", args: [releasedKeys, releasedMouseButtons] });
      return { releasedKeys, releasedMouseButtons };
    },
    evalJson: async (expr: string) => {
      evalCount += 1;
      if (expr.includes("detectAuthGate()")) {
        authGateChecks += 1;
        if (opts?.authGateOnSecondCall && authGateChecks >= 2) {
          return "检测到登录弹窗，请人工处理";
        }
        return null;
      }
      if (expr.includes("locateForAction(")) {
        if (expr.includes("missing-target")) {
          return { found: false, error: "未找到目标元素：missing-target" };
        }
        return { found: true, x: 320, y: 240, viewportW: sess.viewportW, viewportH: sess.viewportH, label: "MockBtn" };
      }
      if (expr.includes("beginScroll(")) return 0;
      if (expr.includes("finishScroll(")) return { beforeY: 0, afterY: 200, moved: true };
      return null;
    },
  };

  const engine = new AiBrowserEngine({} as never);
  const pool = new Map([["ptl-chain", sess]]);
  const space = {
    id: "ai-chain-test",
    portalId: "ptl-chain",
    activePage: "p1",
    ownership: "agentWorking",
    revision: 1,
    updatedAt: Date.now(),
    pool,
    pages: [
      {
        label: "p1",
        targetId: "t1",
        portalKey: "ptl-chain",
        url: sess.url,
        title: sess.title,
        documentGeneration: 1,
        openedAt: Date.now(),
      },
    ],
    timeline: [],
  };
  (engine as unknown as { spaces: Map<string, unknown> }).spaces.set(space.id, space);
  return {
    engine,
    sess,
    space,
    calls,
    getEvalCount: () => evalCount,
    getAuthGateChecks: () => authGateChecks,
    getCaptureOnceCalls: () => captureOnceCalls,
    getReleasedAllCount: () => releasedAllCount,
    getHeldKeys: () => [...heldKeys],
    getHeldButtons: () => [...heldButtons],
    setSceneColor: (rgb: [number, number, number]) => {
      sceneColor = rgb;
    },
  };
}

describe("CdpSession continuous key-hold (autoRepeat + canvas focus + finally release) & held-input tracking", () => {
  test("parseCdpKeyChord maps modifier keys, Space, and KeyX/DigitN codes with accurate virtual key codes", () => {
    const shift = parseCdpKeyChord("Shift");
    assert.equal(shift.def.key, "Shift");
    assert.equal(shift.def.code, "ShiftLeft");
    assert.equal(shift.def.windowsVirtualKeyCode, 16);

    const keyW = parseCdpKeyChord("KeyW");
    assert.equal(keyW.def.key, "w");
    assert.equal(keyW.def.code, "KeyW");
    assert.equal(keyW.def.windowsVirtualKeyCode, 87);

    const space = parseCdpKeyChord("Space");
    assert.equal(space.def.key, " ");
    assert.equal(space.def.code, "Space");
    assert.equal(space.def.windowsVirtualKeyCode, 32);
  });

  test("holdKeys ensures interactive canvas focus, emits autoRepeat ticks at KEY_HOLD_REPEAT_INTERVAL_MS, and releases cleanly in finally", async () => {
    const cdpEvents: Array<{ method: string; params: Record<string, unknown> }> = [];
    const sess = new CdpSession("p-hold", "tab-hold", DEMO_URL);
    (sess as unknown as { cdp: (m: string, p: Record<string, unknown>) => Promise<unknown> }).cdp = async (
      method,
      params,
    ) => {
      cdpEvents.push({ method, params });
      if (method === "Runtime.evaluate") return { result: { value: true } };
      return {};
    };

    const holdDurationMs = KEY_HOLD_REPEAT_INTERVAL_MS * 4;
    const t0 = Date.now();
    await sess.holdKeys(["Shift", "w"], holdDurationMs);
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs >= holdDurationMs - 25, `expected hold >= ${holdDurationMs - 25}ms, got ${elapsedMs}ms`);

    const focusEval = cdpEvents.find(
      (e) => e.method === "Runtime.evaluate" && String(e.params.expression ?? "").includes("pointerLockElement"),
    );
    assert.ok(focusEval, "holdKeys must run interactive surface focus probe before key dispatch");
    assert.ok(
      !String(focusEval.params.expression).includes(".click("),
      "focus helper must never synthesize a click event",
    );

    const keyEvents = cdpEvents.filter((e) => e.method === "Input.dispatchKeyEvent");
    const initialWDown = keyEvents.find((e) => e.params.key === "w" && e.params.type === "keyDown" && !e.params.autoRepeat);
    const repeatWDowns = keyEvents.filter((e) => e.params.key === "w" && e.params.type === "keyDown" && e.params.autoRepeat === true);
    const wUp = keyEvents.find((e) => e.params.key === "w" && e.params.type === "keyUp");
    const shiftDown = keyEvents.find((e) => e.params.key === "Shift" && e.params.type === "rawKeyDown");
    const shiftUp = keyEvents.find((e) => e.params.key === "Shift" && e.params.type === "keyUp");

    assert.ok(shiftDown && shiftDown.params.code === "ShiftLeft" && shiftDown.params.windowsVirtualKeyCode === 16);
    assert.ok(initialWDown && initialWDown.params.code === "KeyW" && initialWDown.params.windowsVirtualKeyCode === 87);
    assert.equal(initialWDown.params.modifiers, 8);
    assert.ok(repeatWDowns.length >= 2, `expected >= 2 autoRepeat ticks during ${holdDurationMs}ms hold, got ${repeatWDowns.length}`);
    for (const rep of repeatWDowns) {
      assert.equal(rep.params.modifiers, 8, "autoRepeat ticks must preserve active Shift modifier bitmask");
      assert.equal(rep.params.code, "KeyW");
    }
    assert.ok(wUp && shiftUp);
    assert.equal(wUp.params.modifiers, 8);
    assert.equal(shiftUp.params.modifiers, 0);
    assert.deepEqual(sess.getHeldInputs(), { keys: [], mouseButtons: [] });
  });

  test("holdKeys guarantees reverse-order keyUp release even when CDP throws mid-hold", async () => {
    const cdpEvents: Array<{ method: string; params: Record<string, unknown> }> = [];
    let keyDownCount = 0;
    const sess = new CdpSession("p-err", "tab-err", DEMO_URL);
    (sess as unknown as { cdp: (m: string, p: Record<string, unknown>) => Promise<unknown> }).cdp = async (
      method,
      params,
    ) => {
      cdpEvents.push({ method, params });
      if (method === "Input.dispatchKeyEvent" && (params.type === "keyDown" || params.type === "rawKeyDown")) {
        keyDownCount += 1;
        if (keyDownCount === 3) {
          throw new Error("simulated CDP disconnect during autoRepeat tick");
        }
      }
      return {};
    };

    await assert.rejects(sess.holdKeys(["Shift", "w"], KEY_HOLD_REPEAT_INTERVAL_MS * 3), /simulated CDP disconnect/);
    const keyUps = cdpEvents.filter((e) => e.method === "Input.dispatchKeyEvent" && e.params.type === "keyUp");
    assert.deepEqual(
      keyUps.map((e) => e.params.key),
      ["w", "Shift"],
      "finally block must release held keys in reverse order after mid-hold throw",
    );
    assert.deepEqual(sess.getHeldInputs(), { keys: [], mouseButtons: [] });
  });

  test("keyHalf + mouseButton track held inputs and releaseAllHeldInputs cleans up every held key and button", async () => {
    const cdpEvents: Array<{ method: string; params: Record<string, unknown> }> = [];
    const sess = new CdpSession("p-track", "tab-track", DEMO_URL);
    (sess as unknown as { cdp: (m: string, p: Record<string, unknown>) => Promise<unknown> }).cdp = async (
      method,
      params,
    ) => {
      cdpEvents.push({ method, params });
      return {};
    };

    await sess.keyHalf("down", "Shift");
    await sess.keyHalf("down", "w");
    await sess.mouseButton("down", 400, 300, "right");
    assert.deepEqual(sess.getHeldInputs(), { keys: ["Shift", "w"], mouseButtons: ["right"] });

    // `w` keyDown must have inherited Shift modifier bitmask (8) automatically.
    const wDown = cdpEvents.find((e) => e.method === "Input.dispatchKeyEvent" && e.params.key === "w");
    assert.equal(wDown?.params.modifiers, 8);

    const released = await releaseAllHeldInputs(sess);
    assert.deepEqual(released, { releasedKeys: ["w", "Shift"], releasedMouseButtons: ["right"] });
    assert.deepEqual(sess.getHeldInputs(), { keys: [], mouseButtons: [] });
  });
});

describe("AiBrowserEngine wait durationMs, upgraded 32-step fast batch, single-RPC observation & stuck-input cleanup", () => {
  test("op='wait' honors durationMs and ms (including numeric strings) instead of sleeping 10 seconds", async () => {
    const fx = makeMockBrowserFixture();

    const t0 = Date.now();
    const r1 = await fx.engine.act({
      spaceId: fx.space.id,
      op: "wait",
      durationMs: 60,
      actor: "agent",
    });
    const d1 = Date.now() - t0;
    assert.equal(r1.ok, true);
    assert.ok(d1 >= 45 && d1 < 1_500, `expected wait(durationMs=60) near 60ms, got ${d1}ms`);

    const t1 = Date.now();
    const r2 = await fx.engine.act({
      spaceId: fx.space.id,
      op: "wait",
      ms: "55" as unknown as number,
      actor: "agent",
    });
    const d2 = Date.now() - t1;
    assert.equal(r2.ok, true);
    assert.ok(d2 >= 40 && d2 < 1_500, `expected wait(ms='55') near 55ms, got ${d2}ms`);
  });

  test("op='batch' supports 32 actions, repeat + intervalMs bursts, fast-batch auth/capture elision, and single-RPC screenshotAfter + visualDiffAfter", async () => {
    const fx = makeMockBrowserFixture();

    // 32 steps must be accepted (up from 16), 33 must be rejected.
    const actions32 = Array.from({ length: MAX_BROWSER_BATCH_ACTIONS }, () => ({ op: "wait", durationMs: 16 }));
    const res32 = await fx.engine.act({
      spaceId: fx.space.id,
      op: "batch",
      actions: actions32,
      actor: "agent",
    });
    assert.equal(res32.ok, true);
    assert.equal(res32.batchResults?.length, 32);

    await assert.rejects(
      fx.engine.act({
        spaceId: fx.space.id,
        op: "batch",
        actions: Array.from({ length: MAX_BROWSER_BATCH_ACTIONS + 1 }, () => ({ op: "wait", durationMs: 16 })),
        actor: "agent",
      }),
      /1\.\.32/,
    );

    // Fast batch with repeat + numeric strings + single-RPC visualDiffAfter & screenshotAfter.
    const fx2 = makeMockBrowserFixture();
    const res = await fx2.engine.act({
      spaceId: fx2.space.id,
      op: "batch",
      coordSpace: "norm1000",
      screenshotAfter: true,
      visualDiffAfter: true,
      actor: "agent",
      actions: [
        { op: "key_down", key: "Shift" },
        { op: "press", key: "w", holdMs: "90" },
        { op: "press", key: "Space", repeat: "3", intervalMs: "20" },
        { op: "drag", x: "500", y: "500", toX: "750", toY: "500", steps: "8", durationMs: "40", button: "right" },
        { op: "key_up", key: "Shift" },
        { op: "wait", durationMs: "30" },
      ],
    });

    assert.equal(res.ok, true);
    // 1 + 1 + 3 (repeat) + 1 + 1 + 1 = 8 expanded executions
    assert.equal(res.batchResults?.length, 8);
    assert.ok(res.screenshotBase64?.startsWith("/9j/"), "screenshotAfter must return compressed JPEG in the same RPC");
    assert.ok(res.visualDiff, "visualDiffAfter must return visualDiff in the same RPC");
    assert.equal(res.visualDiff.changed, true, "visualDiffAfter must detect visual change caused by batch actions");

    // Verify numeric-string holdMs="90" routed to holdKeys (NOT pressKey!).
    const holdCall = fx2.calls.find((c) => c.method === "holdKeys");
    assert.deepEqual(holdCall, { method: "holdKeys", args: [["w"], 90] });
    const dragCall = fx2.calls.find((c) => c.method === "dragPoints");
    assert.deepEqual(dragCall, { method: "dragPoints", args: [640, 360, 960, 360, 8, { button: "right", durationMs: 40 }] });

    // Fast batch must NOT run detectAuthGate or captureOnce on every rapid non-navigating step.
    assert.equal(fx2.getCaptureOnceCalls(), 0, "fast batch must skip per-step captureOnce between rapid inputs");
    assert.ok(
      fx2.getAuthGateChecks() <= 2,
      `fast batch should check detectAuthGate at entry + batch end (<= 2), got ${fx2.getAuthGateChecks()}`,
    );
  });

  test("op='batch' re-checks detectAuthGate after URL navigation inside the chain", async () => {
    const fx = makeMockBrowserFixture();
    const res = await fx.engine.act({
      spaceId: fx.space.id,
      op: "batch",
      actor: "agent",
      actions: [
        { op: "click", x: 100, y: 100 },
        { op: "navigate", url: DEMO_URL_NEXT },
        { op: "click", x: 120, y: 120 },
      ],
    });
    assert.equal(res.ok, true);
    // 1st click (URL 1) + 2nd click (URL 2 after navigate) + batch-end check = 3 checks.
    assert.equal(fx.getAuthGateChecks(), 3);
  });

  test("op='batch' finally guard releases every held key and mouse button on mid-batch error and on agentHandoff", async () => {
    const fx = makeMockBrowserFixture();
    const failRes = await fx.engine.act({
      spaceId: fx.space.id,
      op: "batch",
      actor: "agent",
      stopOnError: true,
      actions: [
        { op: "key_down", key: "Shift" },
        { op: "key_down", key: "w" },
        { op: "mouse_down", x: 500, y: 300, button: "right" },
        { op: "click", target: "missing-target" },
        { op: "key_up", key: "w" },
      ],
    });
    assert.equal(failRes.ok, false);
    assert.equal(fx.getReleasedAllCount(), 1, "failed batch must call releaseAllHeldInputs in finally");
    assert.deepEqual(fx.getHeldKeys(), [], "0 keys may remain stuck after mid-batch error");
    assert.deepEqual(fx.getHeldButtons(), [], "0 mouse buttons may remain stuck after mid-batch error");

    // Auth-gate handoff at batch end must also release held inputs.
    const fxHandoff = makeMockBrowserFixture({ authGateOnSecondCall: true });
    const handoffRes = await fxHandoff.engine.act({
      spaceId: fxHandoff.space.id,
      op: "batch",
      actor: "agent",
      actions: [
        { op: "key_down", key: "w" },
        { op: "mouse_down", x: 400, y: 300, button: "left" },
      ],
    });
    assert.equal(handoffRes.ok, false);
    assert.equal(handoffRes.ownership, "agentHandoff");
    assert.equal(fxHandoff.getReleasedAllCount(), 1, "handoff batch must release all held inputs");
    assert.deepEqual(fxHandoff.getHeldKeys(), []);
    assert.deepEqual(fxHandoff.getHeldButtons(), []);
  });
});

describe("Relay plugins.ts schema, numeric-string coercion, post-chain image/diff forwarding & device auto-pinning", () => {
  test("coerceFiniteNumber and normalizeBrowserBatchActions coerce numeric strings and drop non-finite junk", () => {
    assert.equal(coerceFiniteNumber("1500"), 1500);
    assert.equal(coerceFiniteNumber(" 42.5 "), 42.5);
    assert.equal(coerceFiniteNumber("NaN"), undefined);
    assert.equal(coerceFiniteNumber("Infinity"), undefined);
    assert.equal(coerceFiniteNumber(""), undefined);

    const normalized = normalizeBrowserBatchActions([
      { op: "press", key: "w", holdMs: "1200", repeat: "2", intervalMs: "50" },
      { op: "drag", x: "500", y: "500", toX: "700", toY: "500", steps: "16", durationMs: "350" },
      { op: "wait", durationMs: "250", timeoutMs: "not-a-num" },
    ]);
    assert.deepEqual(normalized, [
      { op: "press", key: "w", holdMs: 1200, repeat: 2, intervalMs: 50 },
      { op: "drag", x: 500, y: 500, toX: 700, toY: 500, steps: 16, durationMs: 350 },
      { op: "wait", durationMs: 250 },
    ]);
  });

  test("browser_act schema documents batch (1..32), screenshotAfter, visualDiffAfter, repeat/intervalMs, and hides takeover", () => {
    const defs = pluginToolDefs({ herdr: false, uniflo: false, browser: true, workspace: false, webfetch: false, webhooks: false }, []);
    const actDef = defs.find((d) => d.name === "browser_act");
    assert.ok(actDef);
    const props = (actDef.input_schema as { properties: Record<string, Record<string, unknown>> }).properties;
    assert.ok(actDef.description.includes("batch"));
    assert.ok(actDef.description.includes("screenshotAfter"));
    assert.ok(actDef.description.includes("visualDiffAfter"));
    assert.ok(!(props.op!.enum as string[]).includes("takeover"));
    assert.ok("screenshotAfter" in props);
    assert.ok("visualDiffAfter" in props);
    const actionItemProps = (props.actions!.items as { properties: Record<string, unknown> }).properties;
    for (const field of ["op", "holdMs", "keys", "durationMs", "coordSpace", "repeat", "intervalMs", "steps"]) {
      assert.ok(field in actionItemProps, `actions.items.properties must include ${field}`);
    }
  });

  test("executePluginTool coerces top-level & batch numeric strings, forwards screenshotAfter/visualDiffAfter, attaches JPEG image & visualDiff text, and auto-pins device", async () => {
    const sent: Array<{ deviceId: string; method: string; params: Record<string, unknown>; timeoutMs?: number }> = [];
    const pinned = new Map<string, string>([["host-win", "sp-game-1"]]);
    const onlineHosts = new Set(["host-mac", "host-win"]);
    const fakeJpeg = makeFakeJpegBase64();

    const makeDeps = (): PluginExecDeps => ({
      plugins: { herdr: false, uniflo: false, browser: true, workspace: false, webfetch: false, webhooks: false },
      webhooks: [],
      resolveDevice: (ref) => {
        if (typeof ref !== "string" || !ref.trim()) {
          throw new Error("要指定电脑：host-mac=MacBook、host-win=GamePC");
        }
        if (onlineHosts.has(ref.trim())) return ref.trim();
        throw new Error(`没有叫「${ref}」的电脑`);
      },
      deviceName: (id) => (id === "host-win" ? "GamePC" : "MacBook"),
      getPinnedBrowserSpace: (devId) => pinned.get(devId),
      setPinnedBrowserSpace: (devId, spaceId) => pinned.set(devId, spaceId),
      isDeviceOnline: (devId) => onlineHosts.has(devId),
      requireConfirm: () => null,
      callHost: async <T,>(deviceId: string, method: string, params: Record<string, unknown>, timeoutMs?: number) => {
        sent.push({ deviceId, method, params, timeoutMs });
        return {
          ok: true,
          spaceId: "sp-game-1",
          page: "p1",
          ownership: "agentWorking",
          screenshotBase64: fakeJpeg,
          visualDiff: {
            changed: true,
            relevant: true,
            bodyChanged: true,
            targetChanged: false,
            changedRatio: 0.35,
            digest: "abc123",
            baselineDigest: "prev000",
          },
          batchResults: [
            { index: 0, op: "press", ok: true },
            { index: 1, op: "wait", ok: true },
          ],
        } as T;
      },
    });

    // Omit `device` with 2 online hosts -> must auto-route to `host-win` via pinned space!
    const res = await executePluginTool(
      "browser_act",
      {
        op: "batch",
        screenshotAfter: true,
        visualDiffAfter: true,
        actions: [
          { op: "press", key: "w", holdMs: "1500" },
          { op: "wait", durationMs: "200" },
        ],
      },
      makeDeps(),
    );

    assert.ok(res);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.deviceId, "host-win", "follow-up browser_act without device must auto-pin to host-win");
    assert.equal(sent[0]!.params.spaceId, "sp-game-1");
    assert.equal(sent[0]!.params.screenshotAfter, true);
    assert.equal(sent[0]!.params.visualDiffAfter, true);
    assert.deepEqual(sent[0]!.params.actions, [
      { op: "press", key: "w", holdMs: 1500 },
      { op: "wait", durationMs: 200 },
    ]);
    assert.equal(res.images?.length, 1);
    assert.equal(res.images?.[0]?.mime, "image/jpeg");
    assert.equal(res.images?.[0]?.data, fakeJpeg);
    assert.match(res.out, /visualDiff=changed:true/);
    assert.match(res.out, /\[已附带 image\/jpeg 截图\]/);

    // When NO host has a pinned space and multiple hosts are online, omitting `device` MUST still error.
    pinned.clear();
    await assert.rejects(
      executePluginTool("browser_act", { op: "open", url: DEMO_URL }, makeDeps()),
      /要指定电脑/,
    );
  });
});
