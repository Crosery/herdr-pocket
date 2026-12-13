import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocketServer } from "ws";
import {
  buildChromiumLaunchArgs,
  CdpSession,
  computeEffectiveScreencastTarget,
  resolveEffectiveViewportDpr,
} from "../src/portal/cdpBrowser.ts";

test("AI Chromium needs a physical backing store as well as a page scale", () => {
  const launch = { runtimeDir: "test", viewportW: 1120, viewportH: 680, isHeadlessShell: false, needsNoSandbox: false };
  const flag = "--force-device-scale-factor=2";
  assert.ok(buildChromiumLaunchArgs({ ...launch, backingScale: 2 }).includes(flag));
  assert.ok(!buildChromiumLaunchArgs(launch).includes(flag));
  assert.ok(!buildChromiumLaunchArgs({ ...launch, backingScale: 2, headed: true }).includes(flag));
  assert.equal(resolveEffectiveViewportDpr(2, false, false, 2), 2);
  assert.equal(resolveEffectiveViewportDpr(2, false, false), 1);
  assert.equal(resolveEffectiveViewportDpr(3, true, false, 2), 3);
  assert.equal(resolveEffectiveViewportDpr(3, false, true, 2), 1.5);
  for (const dpr of [NaN, Infinity, -2, 0, 1, 1.25, 1.5, 2, 3]) {
    assert.equal(
      resolveEffectiveViewportDpr(dpr, false, false, 2),
      Number.isFinite(dpr) ? Math.min(2, Math.max(1, dpr)) : 1,
    );
  }
});

test("new, attached and prewarmed pages keep their CSS coordinates and stream physical pixels across screen changes", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const calls: { method: string; params: Record<string, number> }[] = [];
  server.on("connection", (ws) =>
    ws.on("message", (data) => {
      const { id, method, params } = JSON.parse(data.toString());
      calls.push({ method, params });
      ws.send(JSON.stringify({ id, result: {} }));
    }),
  );
  const viewport = { width: 1120, height: 680, dpr: 2 };
  for (const mode of ["open", "attach", "warm"]) {
    calls.length = 0;
    const page = new CdpSession(mode, mode, "about:blank", undefined, false, mode === "open" ? viewport : undefined, 2);
    t.after(() => page.close());
    page.onFrame(() => {});
    await page.connect(`ws://127.0.0.1:${addr.port}`, {
      skipInitialNavigate: true,
      initialViewport: mode === "attach" ? viewport : undefined,
    });
    if (mode === "warm") await page.setViewport(1120, 680, 2);
    const last = (method: string) => calls.filter((c) => c.method === method).at(-1)!.params;
    const assertSize = (dpr: number) => {
      const metrics = last("Emulation.setDeviceMetricsOverride");
      const stream = last("Page.startScreencast");
      assert.deepEqual([metrics.width, metrics.height, metrics.deviceScaleFactor], [1120, 680, dpr]);
      assert.deepEqual([stream.maxWidth, stream.maxHeight, stream.everyNthFrame], [1120 * dpr, 680 * dpr, 1]);
    };
    assertSize(2);
    const starts = () => calls.filter((c) => c.method === "Page.startScreencast").length;
    const count = starts();
    await page.setViewport(1120, 680, 2);
    assert.equal(starts(), count, "repeated stage measurements must not interrupt the stream");
    for (const dpr of [1, 2]) {
      await page.setViewport(1120, 680, dpr);
      assertSize(dpr);
    }
    await page.updateScreencastConfig({ maxWidth: 960 });
    assert.equal(last("Page.startScreencast").maxWidth, 960, "respect the viewer's bandwidth limit");
    await page.setViewport(1280, 800, 2);
    assert.equal(last("Page.startScreencast").maxWidth, 960, "resize must preserve a smaller viewer budget");
    page.close();
  }
});

test("wide HiDPI motion fits the live pixel budget without changing CSS aspect or downscaling 1x displays", () => {
  for (const [width, height] of [
    [1120, 680],
    [1280, 800],
    [1728, 1000],
    [1920, 1080],
    [3840, 2160],
  ] as const) {
    for (const dpr of [1, 1.25, 1.5, 2]) {
      const frame = computeEffectiveScreencastTarget({
        viewportW: width,
        viewportH: height,
        viewportDpr: dpr,
        maxWidth: 3840,
        backingScale: 2,
      });
      assert.ok(frame.width >= width && frame.width <= width * dpr);
      assert.ok(Math.abs(frame.height - (frame.width * height) / width) <= 0.5);
      if (width * height * dpr ** 2 <= 2560 * 1600) assert.equal(frame.width, width * dpr);
      assert.ok(frame.width * frame.height <= Math.max(2560 * 1600, width * height) + frame.width);
    }
  }
});

test("trackpad subpixels survive a delayed wheel acknowledgement and a burst in both directions", async () => {
  const page = new CdpSession("wheel", "target", "about:blank");
  const sent: Array<{ deltaX: number; deltaY: number }> = [];
  let acknowledge!: () => void;
  const ack = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  Object.assign(page, {
    cdp: (_method: string, params: { deltaX: number; deltaY: number }) => {
      sent.push(params);
      return ack;
    },
  });
  for (let i = 0; i < 1000; i++) {
    await page.dispatchInput({ type: "wheel", nx: 0.5, ny: 0.5, deltaX: -0.125, deltaY: 0.25 });
  }
  assert.equal(sent.length, 1);
  acknowledge();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await page.wheelAt(80, 100, 0.125, -0.25);
  assert.deepEqual(
    sent.map(({ deltaX, deltaY }) => [deltaX, deltaY]),
    [
      [-0.125, 0.25],
      [-124.875, 249.75],
      [0.125, -0.25],
    ],
  );
  page.close();
});

test(
  "an idle screenshot cannot start a JPEG feedback loop or repaint over new motion",
  { timeout: 5000 },
  async (t) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const page = new CdpSession("test", "target", "about:blank");
    t.after(() => {
      page.close();
      for (const ws of server.clients) ws.terminate();
      server.close();
    });
    const painted: string[] = [];
    const data = (n: number) => Buffer.alloc(42000, n).toString("base64");
    const jpeg = (sessionId: number, image: number) =>
      [...server.clients][0]!.send(
        JSON.stringify({
          method: "Page.screencastFrame",
          params: { sessionId, data: data(image) },
        }),
      );
    const acks: number[] = [];
    let resolveSharp!: () => void;
    const sharp = new Promise<void>((resolve) => {
      resolveSharp = resolve;
    });
    let resolveLastAck!: () => void;
    const lastAck = new Promise<void>((resolve) => {
      resolveLastAck = resolve;
    });
    let screenshots = 0;
    server.on("connection", (ws) =>
      ws.on("message", (raw) => {
        const { method, id, params } = JSON.parse(raw.toString());
        if (method === "Page.screencastFrameAck") {
          acks.push(params.sessionId);
          if (params.sessionId === 4) resolveLastAck();
        }
        if (method === "Page.captureScreenshot" && params.format === "png") {
          screenshots++;
          if (screenshots === 2) jpeg(4, 4); // The user moved again while the PNG was encoding.
          ws.send(JSON.stringify({ id, result: { data: data(9) } }));
        } else ws.send(JSON.stringify({ id, result: {} }));
      }),
    );
    await page.updateScreencastConfig({ quality: 88 });
    page.onFrame((frame) => {
      painted.push(`${frame.mime}:${frame.rawBytes?.[0]}`);
      if (frame.mime === "image/png") resolveSharp();
    });
    await page.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true, fastOpen: true });
    jpeg(1, 1);
    await sharp;
    jpeg(2, 1); // Real Chromium can re-emit the identical cast after captureScreenshot.
    await page.rawCdp("Runtime.evaluate", { expression: "0" });
    assert.deepEqual(painted, ["image/jpeg:1", "image/png:9"]);
    jpeg(3, 3);
    await lastAck;
    await page.rawCdp("Runtime.evaluate", { expression: "0" });
    assert.deepEqual(painted, ["image/jpeg:1", "image/png:9", "image/jpeg:3", "image/jpeg:4"]);
    assert.deepEqual(acks, [1, 2, 3, 4]);
  },
);
