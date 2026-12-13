import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { tmpdir } from 'node:os';
import { RTCPeerConnection } from 'werift';
import { WEBRTC_RPC_CHANNEL } from '@herdr-pocket/protocol';
import { selectWebRtcIceInterfaceAddresses, WebRtcDirectServer } from '../src/webrtc.ts';
import { ChunkedPutManager } from '../src/put.ts';
import { PortalFileTicketStore } from '../src/portal/p2pFiles.ts';

// Local-only RFC 5389 Binding responders. Bind on the same local IPv4 address werift binds to
// (Windows Winsock2 does not route packets from a NIC-bound socket to 127.0.0.1).
// No public STUN, relay, or remote device is contacted.
async function stunFixture(respond: boolean) {
  const bindHost = selectWebRtcIceInterfaceAddresses()?.udp4 ?? '127.0.0.1';
  const socket = createSocket('udp4');
  await new Promise<void>(resolve => socket.bind(0, bindHost, resolve));
  const ports = new Set<number>();
  socket.on('message', (packet, peer) => {
    ports.add(peer.port);
    if (!respond || packet.length < 20 || packet.readUInt16BE() !== 1) return;
    const reply = Buffer.alloc(32);
    reply.writeUInt16BE(0x101);
    reply.writeUInt16BE(12, 2);
    packet.copy(reply, 4, 4, 20);
    reply.writeUInt16BE(0x20, 20);
    reply.writeUInt16BE(8, 22);
    reply[25] = 1;
    reply.writeUInt16BE(peer.port ^ 0x2112, 26);
    reply.writeUInt32BE((0xcb00712a ^ 0x2112a442) >>> 0, 28); // TEST-NET-3
    socket.send(reply, peer.port, peer.address);
  });
  return {socket,ports,urls:`stun:${bindHost}:${socket.address().port}`};
}

test('a silent first STUN does not hide a working second STUN on the same authenticated peer', async t => {
  const blackhole = await stunFixture(false);
  const healthy = await stunFixture(true);
  const server = new WebRtcDirectServer({
    hostId:()=> 'fixture', iceServers:[{ urls:blackhole.urls },{ urls:healthy.urls }],
    onFrame(){},onClose(){},chunkedPut:new ChunkedPutManager({filesDir:tmpdir,putThroughHc:async()=>''}),
    portalTickets:new PortalFileTicketStore(),
  });
  const pc = new RTCPeerConnection({iceServers:[],iceUseIpv4:true,iceUseIpv6:false});
  t.after(async()=>{server.stop();await pc.close();blackhole.socket.close();healthy.socket.close();});
  pc.createDataChannel(WEBRTC_RPC_CHANNEL);
  const offer = await pc.createOffer();
  const answer = await server.acceptOffer('viewer',{type:'offer',sdp:offer.sdp!,stunPool:'cn'});
  assert.ok(healthy.ports.size,'second STUN was never tried');
  assert.ok([...healthy.ports].some(port=>blackhole.ports.has(port)), 'matching candidates must use the same ICE socket');
  assert.match(answer.sdp,/203\.0\.113\.42 \d+ typ srflx/);
});
