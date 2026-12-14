import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { CdpSession } from "../src/portal/cdpBrowser.ts";

// Replay real CDP envelope order with a controlled screenshot response and no
// wall-clock sleeps. The JPEG bytes from the temporary surface differ each time.
async function fixture(t: TestContext, external = false, dpr = 1.5) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const viewport = { width: 1280, height: 800, dpr };
  const page = new CdpSession("view", "target", "about:blank", undefined, false, viewport, 2);
  t.after(() => {
    page.close();
    for (const peer of server.clients) peer.terminate();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const acks: number[] = [];
  const paints: string[] = [];
  const shots: number[] = [];
  // A navigating page must also clear the existing blank-frame size filter.
  const image = (value: number) => Buffer.alloc(page.url === "about:blank" ? 512 : 42000, value).toString("base64");
  let beforeReply = () => {};
  server.on("connection", (ws) =>
    ws.on("message", (raw) => {
      const { method, id, params } = JSON.parse(String(raw));
      if (method === "Page.screencastFrameAck") acks.push(params.sessionId);
      if (method === "Page.captureScreenshot") {
        shots.push(id);
        beforeReply();
        ws.send(JSON.stringify({ id, result: { data: image(99) } }));
      } else ws.send(JSON.stringify({ id, result: {} }));
    }),
  );
  await page.updateScreencastConfig({ quality: 58, maxWidth: 1180, idle: { quality: 82, maxWidth: 2560 } });
  page.onFrame((frame) => paints.push(`${frame.seq}:${frame.mime}:${frame.rawBytes?.[0]}`));
  await page.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true, skipDeviceMetricsOverride: external });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let sessionId = 0;
  const cast = (value: number, deviceWidth?: number, deviceHeight?: number, timestamp?: number) => {
    [...server.clients][0]!.send(
      JSON.stringify({
        method: "Page.screencastFrame",
        params: { sessionId: ++sessionId, data: image(value), metadata: { deviceWidth, deviceHeight, timestamp } },
      }),
    );
  };
  const sync = async () => {
    // The second round trip drains acknowledgements sent during the first.
    await page.rawCdp("Runtime.evaluate", { expression: "0" });
    await page.rawCdp("Runtime.evaluate", { expression: "0" });
  };
  const settle = async (during = () => {}) => {
    await sync();
    beforeReply = during;
    t.mock.timers.tick(1000);
    await page["captureInflight"];
    beforeReply = () => {};
    await sync();
  };
  return { page, cast, sync, settle, paints, shots, acks };
}

for (const order of ["during", "after"] as const) {
  test(`a temporary backing surface ${order} capture is ACKed without displacing the idle PNG`, async (t) => {
    const { cast, settle, paints, shots, acks } = await fixture(t);
    cast(1, 1280, 800);
    const transient = () => cast(2, 960, 600);
    await settle(order === "during" ? transient : undefined);
    if (order === "after") transient();
    cast(1, 1280, 800);
    await settle();
    assert.deepEqual(acks, [1, 2, 3]);
    assert.deepEqual(paints, ["1:image/jpeg:1", "2:image/png:99"]);
    assert.equal(shots.length, 1);
  });
}

test("surface churn cannot advance the capture clock or hide real motion during a slow screenshot", async (t) => {
  const { cast, settle, paints, shots, acks } = await fixture(t);
  const base = Date.UTC(2020, 0, 1) / 1000;
  cast(1, 1280, 800, base);
  await settle(() => {
    for (let i = 0; i < 1024; i++) cast(2 + (i % 128), 960, 600, base + 2);
    cast(3, 1280, 800, base + 1);
  });
  assert.deepEqual(paints, ["1:image/jpeg:1", "2:image/jpeg:3"]);
  assert.equal(acks.length, 1026);
  await settle();
  assert.equal(shots.length, 2);
  assert.equal(paints.at(-1), "3:image/png:99");
});

test("preserve new content at the same scroll offset, including casts with incomplete geometry", async (t) => {
  const { cast, settle, sync, paints } = await fixture(t);
  cast(1, 1280, 800);
  await settle();
  cast(2, 1280, 800);
  await settle();
  cast(3, 960, 601);
  cast(4, 1280, 800);
  await settle();
  cast(5, 960);
  await sync();
  assert.deepEqual(
    paints.filter((x) => x.includes("jpeg")).map((x) => x.split(":").at(-1)),
    ["1", "2", "3", "4", "5"],
  );
});

test("a fractional DPR rounding back to the requested viewport cannot suppress motion", async (t) => {
  const { cast, settle, sync, paints } = await fixture(t, false, 1.9999);
  cast(1, 1280, 800);
  await settle();
  cast(2, 1280, 800);
  await sync();
  assert.equal(paints.at(-1), "3:image/jpeg:2");
});

for (const mode of ["external", "native", "unproven", "resized", "navigating"] as const) {
  test(`do not infer screenshot geometry across viewport changes or missing proof (${mode})`, async (t) => {
    const { page, cast, settle, sync, paints } = await fixture(t, mode === "external", mode === "native" ? 2 : 1.5);
    if (mode === "unproven") cast(1, 960, 600);
    else cast(1, 1280, 800);
    await settle();
    if (mode === "resized") {
      await page.setViewport(960, 600, 1.5);
      await page["captureInflight"];
    }
    if (mode === "navigating") {
      page.url = "https://pocket.example.com/next";
      page.markTransitionStart();
    }
    cast(2, 960, 600);
    await sync();
    assert.match(paints.at(-1)!, /:image\/jpeg:2$/);
  });
}
