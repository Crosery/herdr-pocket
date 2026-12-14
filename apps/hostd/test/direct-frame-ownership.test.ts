import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { DIRECT_FROM_HOST, DIRECT_FROM_PHONE, DirectCipher } from "@herdr-pocket/protocol";
import type { WebSocket } from "ws";
import { DirectServer, nodeAead } from "../src/direct.ts";

test("direct frames authenticate before returning independently owned plaintext, even for sliced ciphertext", () => {
  const key = new Uint8Array(32);
  const host = new DirectCipher(nodeAead, key, DIRECT_FROM_HOST);
  const viewer = new DirectCipher(nodeAead, key, DIRECT_FROM_PHONE);
  for (const length of [0, 1, 15, 16, 17, 64, 4096, 192 * 1024, 1024 * 1024]) {
    const expected = Buffer.alloc(length, 42);
    const packet = viewer.sealBytes(expected);
    const storage = Buffer.alloc(packet.length + 13, 73);
    storage.set(packet, 7);
    const slice = storage.subarray(7, 7 + packet.length);
    for (const index of [0, length, slice.length - 1]) {
      slice[index] = slice[index]! ^ 1;
      assert.equal(host.openBytes(slice), null);
      slice[index] = slice[index]! ^ 1;
    }
    const plain = host.openBytes(slice);
    assert.ok(plain);
    assert.equal(host.openBytes(slice), null, "a replay is never accepted");
    storage.fill(0);
    assert.deepEqual(plain, expected);
  }
});

test("direct receiver authenticates the supplied WS buffer in place and ignores bytes outside its view", t => {
  const key = Buffer.alloc(32);
  const viewer = new DirectCipher(nodeAead, key, DIRECT_FROM_PHONE);
  const frames: object[] = [];
  const closed: number[] = [];
  const server = new DirectServer({
    hostId: () => "host",
    onFrame: (_, frame) => frames.push(frame),
    onClose() {},
  });
  const socket = Object.assign(new EventEmitter(), { close: (code: number) => closed.push(code) });
  server["accept"](socket as unknown as WebSocket, "viewer", key);
  const open = t.mock.method(nodeAead, "open");
  const input = { id: "one", body: "示例".repeat(1024) };
  const sealed = viewer.seal(JSON.stringify(input));
  const storage = Buffer.alloc(sealed.byteLength + 10, 45);
  const slice = storage.subarray(5, -5);
  slice.set(sealed);
  socket.emit("message", slice, true);
  assert.deepEqual(frames, [input]);
  assert.ok(open.mock.calls[0]!.arguments[2] === slice, "the receiver duplicated the encrypted frame");
  storage.fill(0);
  const second = { id: "two" };
  const bytes = Uint8Array.from(viewer.seal(JSON.stringify(second)));
  socket.emit("message", bytes.buffer, true);
  assert.deepEqual(frames, [input, second]);
  assert.deepEqual(closed, []);
  socket.emit("message", bytes.buffer, true);
  assert.deepEqual(closed, [4003]);
  assert.equal(frames.length, 2);
  socket.emit("close");
  assert.deepEqual(server.connected(), []);
});
