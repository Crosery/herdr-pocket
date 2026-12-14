import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocketServer } from "ws";
import { CdpSession } from "../src/portal/cdpBrowser.ts";

test("late JPEG encodes are acknowledged without rolling back the displayed page or its sequence", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const page = new CdpSession("view", "tab", "about:blank");
  t.after(() => {
    page.close();
    for (const peer of server.clients) peer.terminate();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const acks: number[] = [];
  server.on("connection", (peer) =>
    peer.on("message", (raw) => {
      const { id, method, params } = JSON.parse(String(raw));
      if (method === "Page.screencastFrameAck") acks.push(params.sessionId);
      peer.send(JSON.stringify({ id, result: {} }));
    }),
  );
  const paints: number[][] = [];
  page.onFrame((f) => {
    if (f.mime === "image/jpeg") paints.push([f.seq, f.rawBytes![0]!]);
  });
  await page.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true, fastOpen: true });
  const send = (id: number, timestamp?: number) =>
    [...server.clients][0]!.send(
      JSON.stringify({
        method: "Page.screencastFrame",
        params: { sessionId: id, data: Buffer.alloc(2048, id).toString("base64"), metadata: { timestamp } },
      }),
    );
  const barrier = async () => {
    await page.rawCdp("Runtime.evaluate", { expression: "0" });
    await page.rawCdp("Runtime.evaluate", { expression: "0" });
  };
  const clock = Date.UTC(2026, 0, 1);
  const now = t.mock.method(Date, "now", () => clock);
  send(1, clock / 1000 - 1);
  send(2, clock / 1000 - 0.1);
  send(3, clock / 1000 - 0.2);
  send(4, clock / 1000 - 0.11);
  send(5, clock / 1000 - 0.1);
  send(6);
  send(7, clock / 1000 - 0.05);
  await barrier();
  assert.deepEqual(acks, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(
    paints,
    [
      [1, 1],
      [2, 2],
      [3, 5],
      [4, 6],
      [5, 7],
    ],
    "equal or missing timestamps keep arrival order",
  );
  // A real system-clock correction affects the local Chromium clock as well.
  const earlier = Date.UTC(2025, 0, 1);
  now.mock.mockImplementation(() => earlier);
  send(8, earlier / 1000 - 0.1);
  send(9, earlier / 1000 - 0.2);
  send(10, earlier / 1000 - 0.05);
  await barrier();
  assert.deepEqual(acks.slice(-3), [8, 9, 10]);
  assert.deepEqual(paints.slice(-2), [
    [6, 8],
    [7, 10],
  ]);
  // A delayed pre-rollback timestamp must not pin the source clock a year into the future.
  send(11, clock / 1000);
  send(12, earlier / 1000);
  send(13, earlier / 1000 - 0.03);
  send(14, earlier / 1000);
  await barrier();
  assert.deepEqual(acks.slice(-4), [11, 12, 13, 14]);
  assert.deepEqual(
    paints.slice(-2).map((p) => p[1]),
    [12, 14],
  );
});
