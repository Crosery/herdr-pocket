import assert from "node:assert/strict";
import test from "node:test";
import { decodeBinaryPortalStreamFrame, type PortalFramePayload } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";

function stream(binary: boolean) {
  const packets: Uint8Array[] = [];
  const json: { event: PortalFramePayload }[] = [];
  let buffered = Infinity;
  const output = { send: (bytes: Uint8Array) => packets.push(bytes), wireId: "wire" };
  const sender: Host = Object.assign(Object.create(Host.prototype), {
    streamSentPortalFrame: new Set(),
    streamPeerBufferedBytes: new Map([["id", () => buffered]]),
    streamReplyBinary: new Map(binary ? [["id", output]] : []),
    streamReply: new Map([["id", (frame: typeof json[number]) => json.push(frame)]]),
  });
  return {
    packets, json, buffer: (size: number) => { buffered = size; },
    send: (rawBytes: Uint8Array | undefined, seq: number, data = "") => {
      sender["sendStream"]("id", { kind: "portal_frame", portalId: "p", title: "演示", seq, rawBytes, data, at: 123 });
    },
  };
}

for (const binary of [false, true]) {
  test(`portal ${binary ? "binary" : "JSON"} preserves subview boundaries, packet ownership and first frame under pressure`, () => {
    const channel = stream(binary);
    const cap = (binary ? 512 : 256) * 1024;
    const bytes = Uint8Array.from({ length: 512 * 1024 + 14 }, (_, i) => i % 251);
    const view = bytes.subarray(7, -7);
    const initial = view.slice();
    channel.send(view, 5);
    bytes.fill(0);
    channel.send(view, 6);
    channel.buffer(cap + 1);
    channel.send(view, 7);
    channel.buffer(cap);
    channel.send(view, 8);
    const frames = binary
      ? channel.packets.map(packet => {
          const decoded = decodeBinaryPortalStreamFrame(packet)!;
          assert.equal(decoded.id, "wire");
          return { ...decoded.meta, bytes: decoded.bytes };
        })
      : channel.json.map(({ event }) => {
          assert.equal("rawBytes" in event, false);
          return { ...event, bytes: new Uint8Array(Buffer.from(event.data, "base64")) };
        });
    assert.deepEqual(frames.map(f => [f.title, f.seq, f.byteLength]), [["演示", 5, initial.length], ["演示", 8, initial.length]]);
    assert.deepEqual(frames[0]!.bytes, initial);
    assert.deepEqual(frames[1]!.bytes, view);
    assert.equal(binary ? channel.json.length : channel.packets.length, 0);
  });
}

test("portal honors pre-encoded data and falls back to JSON for an empty byte view", () => {
  const channel = stream(true);
  channel.send(undefined, 1, "AQID");
  channel.buffer(0);
  channel.send(new Uint8Array(), 2, "BAUG");
  assert.deepEqual([...decodeBinaryPortalStreamFrame(channel.packets[0]!)!.bytes], [1, 2, 3]);
  assert.equal(channel.json[0]!.event.data, "BAUG");
  assert.equal(channel.json[0]!.event.byteLength, 0);
});

test("portal.frame polling preserves pre-encoded data and only encodes the requested subview", async t => {
  const host = new Host({
    config: { server: "http://pocket.example.com", deviceId: "host", name: "fixture", token: "" },
    autoStartUniflo: false,
    directBootstrapPath: null,
    log() {},
  });
  t.after(() => host.stop());
  const get = host["handlers"]["portal.frame"];
  const frame: PortalFramePayload = {
    portalId: "p", seq: 9, mime: "image/png", data: "", width: 1, height: 1, at: 10,
  };
  for (const storage of [Buffer.from([7, 1, 2, 3, 9]), Uint8Array.of(7, 1, 2, 3, 9)]) {
    const rawBytes = storage.subarray(1, -1);
    let data = "";
    host.portal.captureFrame = async () => ({ frame: { ...frame, rawBytes, data }, item: null });
    const first = await get({ portalId: "p" }, "viewer");
    storage.fill(0);
    assert.deepEqual(first, { frame: { ...frame, data: "AQID" }, item: null });
    data = "BAUG";
    assert.deepEqual(await get({ portalId: "p" }, "viewer"), { frame: { ...frame, data }, item: null });
  }
});
