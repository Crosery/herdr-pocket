import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocket, type RawData } from "ws";
import { Relay } from "../src/server.ts";

function nextFrame(ws: WebSocket, type: string) {
  return new Promise<{ text: string; binary: boolean }>((resolve, reject) => {
    function receive(data: RawData, binary: boolean) {
      const text = data.toString();
      if (JSON.parse(text).type !== type) return;
      ws.off("message", receive);
      ws.off("error", reject);
      resolve({ text, binary });
    }
    ws.on("message", receive);
    ws.once("error", reject);
  });
}

test("large broadcasts arrive as identical text with and without WebSocket compression", { timeout: 15_000 }, async (t) => {
  const relay = new Relay({ dbPath: ":memory:", log() {} });
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await relay.close();
  });
  const port = await relay.listen(0, "127.0.0.1");
  async function connect(kind: "host" | "viewer", name: string, perMessageDeflate: boolean) {
    const { device, token } = relay.store.createDevice({ kind, name });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
      perMessageDeflate, headers: { Authorization: `Bearer ${token}` },
    });
    sockets.push(ws);
    await nextFrame(ws, "snapshot");
    assert.equal(ws.extensions.includes("permessage-deflate"), perMessageDeflate);
    return { ws, device };
  }
  const host = await connect("host", "publisher", false);
  const viewers = await Promise.all(Array.from({ length: 32 }, (_, i) => connect("viewer", `reader-${i}`, i % 2 === 0)));
  const agent = { key: "untrusted", deviceId: "other", localId: "t1", source: "herdr", status: "idle", title: "同步𠮷".repeat(8192) };
  const id = host.device.id;
  const expected = JSON.stringify({
    type: "agents", seq: sockets.length + 1, deviceId: id,
    agents: [{ ...agent, deviceId: id, key: `${id}/herdr:t1` }],
  });
  const received = viewers.map(({ ws }) => nextFrame(ws, "agents"));
  host.ws.send(JSON.stringify({ type: "agents", agents: [agent] }));
  for (const message of await Promise.all(received)) {
    assert.equal(message.binary, false);
    assert.equal(message.text, expected);
  }
});
