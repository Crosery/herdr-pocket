import assert from 'node:assert/strict';
import test from 'node:test';
import { DirectLink, DirectError } from '../src/lib/direct.ts';

const sdp='v=0\r\na=candidate:1 1 udp 123 203.0.113.21 5000 typ srflx\r\n';
class CandidatePeer {
  static peers:CandidatePeer[]=[];
  connectionState='new'; iceConnectionState='new'; iceGatheringState='complete';
  localDescription={type:'offer',sdp};
  onicecandidate?: (event:unknown)=>void;
  onconnectionstatechange?: ()=>void;
  channels = new Map<string,any>();
  config:RTCConfiguration;
  constructor(config:RTCConfiguration){ this.config=config;CandidatePeer.peers.push(this); }
  createDataChannel(label:string){ const ch = {label,readyState:'open',bufferedAmount:0,send(){},close(){}}; this.channels.set(label,ch); return ch; }
  async createOffer(){ return this.localDescription; }
  async setLocalDescription(){ this.onicecandidate?.({candidate:{candidate:sdp.split('\r\n')[1]!.slice(2)}}); }
  async setRemoteDescription(){
    if(CandidatePeer.peers.length===1){ this.connectionState='failed'; this.onconnectionstatechange?.(); return; }
    this.connectionState='connected';
    this.channels.get('hp-rpc')?.onmessage?.({data:JSON.stringify({type:'welcome',device:'fixture'})});
  }
  async getStats(){ return new Map(); }
  close(){this.connectionState='closed';}
}
const handlers={onStream(){},onClose(){}};
test('retry the other pool on a new socket when local srflx exists but remote ICE fails; never retry forbidden', async t=>{
  const before=Object.getOwnPropertyDescriptor(globalThis,'RTCPeerConnection');
  Object.defineProperty(globalThis,'RTCPeerConnection',{configurable:true,value:CandidatePeer});
  t.after(()=>{if(before) Object.defineProperty(globalThis,'RTCPeerConnection',before);else Reflect.deleteProperty(globalThis,'RTCPeerConnection');});
  const pools:string[]=[];
  const link=await DirectLink.open('fixture',null,handlers,{signalWebRtc:async offer=>{
    pools.push(offer.stunPool!);
    return {type:'answer',peerId:'fixture',sdp:'v=0\r\n'};
  }});
  try {
    assert.equal(link.transportKind,'webrtc');
    assert.equal(new Set(pools).size,2);
    assert.equal(CandidatePeer.peers[0]?.connectionState,'closed');
    const first=CandidatePeer.peers[0]!.config.iceServers!.map(i=>i.urls);
    assert.ok(CandidatePeer.peers[1]!.config.iceServers!.every(i=>!first.includes(i.urls)));
  } finally { link.close(); }
  let attempts=0;
  await assert.rejects(DirectLink.open('fixture',null,handlers,{signalWebRtc:async()=>{attempts++;throw new DirectError('forbidden','denied');}}), /denied/);
  assert.equal(attempts,1);
});
