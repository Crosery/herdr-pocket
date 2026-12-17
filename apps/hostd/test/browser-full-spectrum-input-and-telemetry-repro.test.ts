import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOSTD_ROOT = path.resolve(TEST_DIR, "..");

function makeFakeCdpSession(viewportW = 1280, viewportH = 720) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const sess = {
    url: "https://game.example.com/play",
    title: "Cloud Canvas Game",
    viewportW,
    viewportH,
    getDialog: () => null,
    getNetworkSeq: () => 0,
    getNetworkSinceSeq: () => [],
    getPageEvents: () => [],
    getFrameSeq: () => 42,
    refreshNavState: async () => undefined,
    captureOnce: async () => undefined,
    setCursorOverlay: () => undefined,
    hoverPoint: async (x: number, y: number) => {
      calls.push({ method: "hoverPoint", args: [x, y] });
    },
    clickPoint: async (x: number, y: number, opts?: unknown) => {
      calls.push({ method: "clickPoint", args: [x, y, opts] });
    },
    dragPoints: async (x1: number, y1: number, x2: number, y2: number, steps?: number, opts?: unknown) => {
      calls.push({ method: "dragPoints", args: [x1, y1, x2, y2, steps, opts] });
    },
    pressKey: async (chord: string) => {
      calls.push({ method: "pressKey", args: [chord] });
    },
    holdKeys: async (chords: string[], holdMs: number) => {
      calls.push({ method: "holdKeys", args: [chords, holdMs] });
    },
    keyHalf: async (kind: "down" | "up", chord: string) => {
      calls.push({ method: "keyHalf", args: [kind, chord] });
    },
    mouseButton: async (kind: "down" | "up", x: number, y: number, button?: string) => {
      calls.push({ method: "mouseButton", args: [kind, x, y, button] });
    },
    evalJson: async () => null,
  };
  return { sess, calls };
}

function attachFakeSpace(engine: AiBrowserEngine, sess: ReturnType<typeof makeFakeCdpSession>["sess"]) {
  const pool = new Map([["ptl-1", sess]]);
  const space = {
    id: "ai-test",
    portalId: "ptl-1",
    activePage: "p1",
    ownership: "agentWorking",
    revision: 1,
    updatedAt: Date.now(),
    pool,
    pages: [
      {
        label: "p1",
        targetId: "t1",
        portalKey: "ptl-1",
        url: sess.url,
        title: sess.title,
        documentGeneration: 1,
        openedAt: Date.now(),
      },
    ],
    timeline: [],
  };
  (engine as unknown as { spaces: Map<string, unknown> }).spaces.set("ai-test", space);
  return space;
}

describe("Browser full-spectrum input ops, norm1000 coordinates, and correlated telemetry", () => {
  test("norm1000 maps 0..1000 coordinates onto actual viewport pixels while raw out-of-bounds CSS warns loudly", async () => {
    const logs: Array<{ level: string; kind: string; msg: string; data?: Record<string, unknown> }> = [];
    const engine = new AiBrowserEngine({
      onLog: (level: string, kind: string, msg: string, data?: Record<string, unknown>) =>
        logs.push({ level, kind, msg, data }),
    } as never);
    const { sess, calls } = makeFakeCdpSession(1280, 720);
    attachFakeSpace(engine, sess);

    const normRes = await engine.act({
      spaceId: "ai-test",
      op: "click",
      x: 500,
      y: 920,
      coordSpace: "norm1000",
      button: "right",
      holdMs: 120,
      traceId: "tr_test_1",
      goalId: "goal_test_1",
    });
    assert.equal(normRes.ok, true);
    assert.deepEqual(normRes.viewport, { width: 1280, height: 720 });
    assert.deepEqual(normRes.resolvedPoint, { x: 640, y: 662, coordSpace: "norm1000" });
    assert.equal(normRes.note, undefined);
    assert.deepEqual(calls[0], {
      method: "clickPoint",
      args: [640, 662, { button: "right", clickCount: 1, holdMs: 120 }],
    });

    const execLog = logs.find((l) => l.kind === "browser.act.exec");
    assert.ok(execLog, "expected structured browser.act.exec telemetry log");
    assert.equal(execLog!.data?.traceId, "tr_test_1");
    assert.equal(execLog!.data?.goalId, "goal_test_1");
    assert.equal(execLog!.data?.resolvedX, 640);
    assert.equal(execLog!.data?.resolvedY, 662);
    assert.equal(execLog!.data?.button, "right");
    assert.equal(execLog!.data?.holdMs, 120);

    // Raw CSS (500, 920) on 1280x720 must flag outOfBounds and tell the model how to fix it
    const oobRes = await engine.act({
      spaceId: "ai-test",
      op: "click",
      x: 500,
      y: 920,
    });
    assert.equal(oobRes.ok, true);
    assert.equal(oobRes.resolvedPoint?.outOfBounds, true);
    assert.match(oobRes.note ?? "", /coordSpace="norm1000"/);
    assert.match(oobRes.note ?? "", /1280×720/);
  });

  test("supports sustained multi-key hold, key_down/key_up, mouse_down/move/up, and right-button paced drag", async () => {
    const engine = new AiBrowserEngine({} as never);
    const { sess, calls } = makeFakeCdpSession(1280, 720);
    attachFakeSpace(engine, sess);

    await engine.act({ spaceId: "ai-test", op: "press", keys: ["Shift", "w"], holdMs: 450 });
    await engine.act({ spaceId: "ai-test", op: "key_down", key: "Space" });
    await engine.act({ spaceId: "ai-test", op: "key_up", key: "Space" });
    await engine.act({ spaceId: "ai-test", op: "mouse_down", x: 500, y: 500, coordSpace: "norm1000", button: "right" });
    await engine.act({ spaceId: "ai-test", op: "mouse_move", x: 750, y: 500, coordSpace: "norm1000" });
    await engine.act({ spaceId: "ai-test", op: "mouse_up", x: 750, y: 500, coordSpace: "norm1000", button: "right" });
    await engine.act({
      spaceId: "ai-test",
      op: "drag",
      x: 500,
      y: 500,
      toX: 800,
      toY: 500,
      coordSpace: "norm1000",
      button: "right",
      steps: 20,
      durationMs: 400,
    });

    assert.deepEqual(calls[0], { method: "holdKeys", args: [["Shift", "w"], 450] });
    assert.deepEqual(calls[1], { method: "keyHalf", args: ["down", "Space"] });
    assert.deepEqual(calls[2], { method: "keyHalf", args: ["up", "Space"] });
    assert.deepEqual(calls[3], { method: "mouseButton", args: ["down", 640, 360, "right"] });
    assert.deepEqual(calls[4], { method: "hoverPoint", args: [960, 360] });
    assert.deepEqual(calls[5], { method: "mouseButton", args: ["up", 960, 360, "right"] });
    assert.deepEqual(calls[6], {
      method: "dragPoints",
      args: [640, 360, 1024, 360, 20, { button: "right", durationMs: 400 }],
    });
  });

  test("cdpBrowser holdKeys and clickPoint always release held keys/buttons inside finally blocks", () => {
    const src = fs.readFileSync(path.join(HOSTD_ROOT, "src/portal/cdpBrowser.ts"), "utf8");
    assert.match(src, /async holdKeys\([\s\S]*?finally\s*\{[\s\S]*?keyHalf\("up"/);
    assert.match(src, /async clickPoint\([\s\S]*?finally\s*\{[\s\S]*?mouseReleased/);
    assert.match(src, /async dragPoints\([\s\S]*?finally\s*\{[\s\S]*?mouseReleased/);
  });
});
