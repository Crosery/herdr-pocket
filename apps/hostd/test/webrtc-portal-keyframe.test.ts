import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBinaryPortalStreamFrame, WEBRTC_BIN_CHUNK_BYTES } from '@herdr-pocket/protocol';
import { WebRtcDirectServer } from '../src/webrtc.ts';

function fixture() {
  const server = Object.create(WebRtcDirectServer.prototype) as WebRtcDirectServer;
  const channel = () => ({ readyState: 'open', bufferedAmount: 0, packets: [] as Buffer[], send(b: Buffer) { this.packets.push(b); } });
  const portal = channel(), bulk = channel(), rpc = channel();
  const active = { portalDc: portal, bulkDc: bulk, rpcDc: rpc, pc: {}, deviceId: 'viewer', fastRpcIds: new Set() };
  const peer = server['ensureControlPeer'](active as never, () => assert.fail('unexpected disconnect'));
  const image = Buffer.alloc(WEBRTC_BIN_CHUNK_BYTES * 13 + 42, 0xa5);
  const send = (id: string, seq: number, mime: 'image/jpeg' | 'image/png' = 'image/jpeg') => {
    const frame = encodeBinaryPortalStreamFrame(id, { seq, mime, portalId: 'browser', width: 1280, height: 800, at: 1 }, image);
    peer.sendBinary!(frame);
    return Buffer.from(frame);
  };
  return { send, portal, bulk, rpc };
}

function verify(chunks: Buffer[], expected: Buffer) {
  assert.equal(chunks.length, 14);
  for (const [i, b] of chunks.entries()) {
    assert.equal(b.toString('ascii', 0, 4), 'PKC1');
    assert.equal(b.readUInt16BE(8), i);
    assert.equal(b.readUInt16BE(10), chunks.length);
  }
  assert.ok(Buffer.concat(chunks.splice(0).map(b => b.subarray(12))).equals(expected));
}

test('first image after every portal promotion and still PNG use reliable ordered fragments, motion remains disposable', () => {
  const { send, portal, bulk, rpc } = fixture();
  for (let i = 0; i < 32; i++) {
    const id = `stream-${i}`;
    verify(bulk.packets, send(id, 711));
    verify(portal.packets, send(id, 712));
    verify(bulk.packets, send(id, 713, 'image/png'));
    assert.equal(rpc.packets.length, 0);
  }
});

test('missing bulk channel uses reliable control and a blocked motion lane cannot swallow a new static viewport', () => {
  const { send, portal, bulk, rpc } = fixture();
  bulk.readyState = 'closed';
  portal.bufferedAmount = 1024 * 1024;
  verify(rpc.packets, send('fresh', 66));
  send('fresh', 67);
  assert.equal(portal.packets.length + rpc.packets.length, 0);
  verify(rpc.packets, send('renewed', 68));
});

test('a negotiated reliable unordered media channel isolates keyframes from bulk RPC replies', () => {
  const { send, portal, bulk } = fixture();
  Object.assign(portal, { ordered: false, maxRetransmits: undefined, maxPacketLifeTime: undefined });
  verify(portal.packets, send('new', 8));
  verify(portal.packets, send('new', 9, 'image/png'));
  assert.equal(bulk.packets.length, 0);
});
