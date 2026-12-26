import assert from "node:assert/strict";
import test from "node:test";
import { BrowserActionDriver, type BrowserBatchStep } from "../src/actionChain/browserDriver.ts";
import type { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import type { CdpSession } from "../src/portal/cdpBrowser.ts";

function gate() {
  let finish!: () => void;
  const value = new Promise<void>(r => { finish = r; });
  return { value, finish };
}

const burst: BrowserBatchStep[] = [{ kind: "press", key: "a" }, { kind: "mouse_move", point: { x: 1, y: 1 } }];
const offline = { captureFrameAfter: false };
function fixture() {
  const listeners = new Set<Parameters<CdpSession["onFrame"]>[0]>();
  const operations: string[] = [];
  const session = {
    evalJson: async () => 1,
    onFrame(cb: Parameters<CdpSession["onFrame"]>[0]) {
      operations.push("attach");
      listeners.add(cb);
      return () => { listeners.delete(cb); operations.push("detach"); };
    },
    pauseScreencastIfIdle() { if (!listeners.size) operations.push("idle"); },
    pressKey: async () => { operations.push("key"); },
    hoverPoint: async () => { operations.push("move"); },
    releaseAllHeldInputs: async () => {
      operations.push("release");
      return { releasedKeys: [], releasedMouseButtons: [] };
    },
  };
  const engine = { getActiveSession: () => session };
  const driver = new BrowserActionDriver({ engine: engine as unknown as AiBrowserEngine, spaceId: "test", actor: "user" });
  return { driver, session, engine, operations, listeners };
}

test("a burst yields the driver's passive capture until the last input is released", async () => {
  const { driver, operations, listeners } = fixture();
  const outcome = await driver.executeBatch(burst, offline);
  assert.equal(outcome.ok, true);
  assert.deepEqual(operations, ["attach", "detach", "idle", "key", "move", "release", "attach"]);
  assert.equal(listeners.size, 1);
  await driver.close();
  assert.equal(listeners.size, 0);
});

test("other viewers are never interrupted and explicit captures still run after successful input", async () => {
  const { session, driver, listeners, operations } = fixture();
  const viewer = () => {};
  session.onFrame(viewer);
  driver.captureFrame = async () => {
    assert.ok(listeners.has(viewer));
    operations.push("explicit");
    return driver.frameSlot.pushRgba({ width: 1, height: 1, rgba: new Uint8Array([0, 0, 0, 255]) });
  };
  session.pressKey = async () => { assert.deepEqual([...listeners], [viewer]); };
  const result = await driver.executeBatch(burst);
  assert.equal(result.ok, true);
  assert.equal(result.latestFrame, driver.frameSlot.peek());
  assert.equal(operations.at(-1), "explicit");
  assert.ok(!operations.includes("idle"));
  await driver.close();
  assert.deepEqual([...listeners], [viewer]);
});

test("overlapping input batches cannot resume preview while a second burst still has the session", async () => {
  const { driver, listeners, session, operations } = fixture();
  const gates = [gate(), gate()];
  const started = [gate(), gate()];
  let step = 0;
  session.pressKey = async () => {
    const id = step++;
    started[id]!.finish();
    await gates[id]!.value;
  };
  const first = driver.executeBatch(burst, offline);
  await started[0]!.value;
  const second = driver.executeBatch(burst, offline);
  await started[1]!.value;
  gates[0]!.finish();
  assert.equal((await first).ok, true);
  assert.equal(listeners.size, 0);
  gates[1]!.finish();
  assert.equal((await second).ok, true);
  assert.equal(listeners.size, 1);
  assert.equal(operations.filter(op => op === "idle").length, 1);
  await driver.close();
});

for (const end of ["abort", "error", "close", "replace"] as const) {
  test("preview cleanup is scoped to its original session on " + end, async () => {
    const { driver, listeners, session, engine, operations } = fixture();
    const next = fixture();
    const controller = new AbortController();
    session.pressKey = async () => {
      if (end === "error") throw new Error("dispatch failed");
      if (end === "abort") controller.abort();
      if (end === "close") await driver.close();
      if (end === "replace") {
        engine.getActiveSession = () => next.session;
        await driver.ensureSession();
      }
    };
    const result = await driver.executeBatch(burst, { ...offline, signal: controller.signal });
    if (end === "error") assert.equal(result.error, "dispatch failed");
    assert.equal(result.aborted, end === "abort");
    assert.equal(listeners.size, end === "close" || end === "replace" ? 0 : 1);
    if (end === "replace") assert.equal(next.listeners.size, 1);
    assert.ok(operations.indexOf("detach") < operations.indexOf("release"));
    if (end === "abort" || end === "error") assert.equal(operations.at(-1), "attach");
    await driver.close();
  });
}
