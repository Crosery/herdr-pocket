import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { CdpSession } from "../src/portal/cdpBrowser.ts";

// A screenshot can temporarily change Chromium's input scale. Hold the CDP response
// until an unrelated round trip proves that all earlier messages reached the socket.
async function holdCapture(t: TestContext) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const page = new CdpSession("feed", "target", "about:blank", undefined, false, undefined, 2);
  t.after(() => {
    page.close();
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  type Finish = (error?: string) => void;
  let hold!: (finish: Finish) => void;
  const started = new Promise<Finish>(resolve => { hold = resolve; });
  const events: Array<{ type: string; x: number; y: number }> = [];
  server.on("connection", ws => ws.on("message", raw => {
    const { id, method, params } = JSON.parse(raw.toString());
    if (method === "Page.captureScreenshot") {
      hold(error => ws.send(JSON.stringify({ id, ...(error ? { error: { message: error } } : { result: { data: "AA==" } }) })));
      return;
    }
    if (method === "Input.dispatchMouseEvent") events.push(params);
    ws.send(JSON.stringify({ id, result: {} }));
  }));
  await page.connect(`ws://127.0.0.1:${addr.port}`);
  const capture = page.capturePng();
  const finish = await started;
  return { page, events, capture, finish };
}

for (const failure of [false, true]) {
  test(`pointer input waits for a ${failure ? "failed" : "successful"} capture without blocking other CDP reads`, async t => {
    const { page, events, capture, finish } = await holdCapture(t);
    const done = failure ? assert.rejects(capture, /unavailable/) : capture;
    const input = Promise.all([page.clickPoint(1100, 20), page.wheelAt(550, 300, 0, 40)]);
    await page.rawCdp("Page.getLayoutMetrics");
    const early = events.length;
    finish(failure ? "unavailable" : undefined);
    await Promise.all([input, done]);
    assert.equal(early, 0, "no mouse input on the transient capture surface");
    assert.deepEqual(events.filter(e => e.type !== "mouseWheel").map(e => [e.type, e.x, e.y]), [
      ["mouseMoved", 1100, 20], ["mousePressed", 1100, 20], ["mouseReleased", 1100, 20],
    ]);
    assert.equal(events.filter(e => e.type === "mouseWheel").length, 1);
  });
}

test("closing during a capture rejects queued pointer input without replay", async t => {
  const { page, events, capture } = await holdCapture(t);
  const pending = Promise.allSettled([capture, page.clickPoint(128, 64), page.hoverPoint(32, 8)]);
  await page.rawCdp("Page.getLayoutMetrics");
  page.close();
  assert.deepEqual((await pending).map(r => r.status), ["rejected", "rejected", "rejected"]);
  assert.equal(events.length, 0);
});
