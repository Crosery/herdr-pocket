import test from 'node:test';
import assert from 'node:assert/strict';
import { DirectDialPool, TransportTraffic } from '../src/lib/transportTraffic.ts';
import { nativeTunnelFailure } from '../src/lib/direct.ts';

test('a multi-host reconnect storm stays bounded, releases failed slots, and needs no polling timer',async()=>{
  const pool = new DirectDialPool(4,64);
  let active=0,peak=0,served=0,overflow=0;
  for(let wave=0;wave<64;wave++){
    await Promise.all(Array.from({length:128},async(_,i)=>{
      const release=await pool.acquire();
      if(!release){overflow++;return;}
      active++;peak=Math.max(peak,active);
      try { await Promise.resolve(); if(i%3===0) throw Error('connection reset'); }
      catch { /* each error still releases the slot */ }
      finally {active--;served++; release();release();}
    }));
  }
  assert.equal(peak,4);assert.equal(served,64*68);assert.equal(overflow,64*60);assert.equal(active,0);
});
test('traffic accounting counts encoded bytes, actual fallback, offsets and surrogate pairs without retaining messages',()=>{
  const meter=new TransportTraffic();
  const text='🗓️ 日历 a\ud800';
  const backing=new Uint8Array(8192);
  for(let i=0;i<10000;i++) {
    meter.add('local','rx',backing.subarray(7,13));
    meter.add('relay','tx',text);
    meter.add('webrtc-p2p','rx',new Uint8Array(31));
  }
  const snap=meter.snapshot();
  assert.equal(snap.routes.local.rx,60000);
  assert.equal(snap.routes.relay.tx,Buffer.byteLength(text)*10000);
  assert.equal(snap.routes['webrtc-p2p'].rx,310000);
  assert.equal(snap.offRelayBytes,370000);
  assert.equal(snap.relayBytes,snap.routes.relay.tx);
  assert.ok(!JSON.stringify(snap).includes('日历'));
  snap.routes.local.rx=0;
  assert.equal(meter.snapshot().routes.local.rx,60000);
});
test('native socket diagnostics separate identity, route, probe and permission failures without echoing remote text',()=>{
  assert.equal(nativeTunnelFailure('host mismatch (expected fixture, got other)'), 'host_mismatch');
  assert.equal(nativeTunnelFailure('network is unreachable'), 'unreachable');
  assert.equal(nativeTunnelFailure('Operation not permitted'), 'permission');
  assert.equal(nativeTunnelFailure('not a direct HTTP responder'), 'probe');
  assert.equal(nativeTunnelFailure('connection refused'), 'refused');
  assert.equal(nativeTunnelFailure('target-private-name: Operation timed out'), 'timeout');
  assert.equal(nativeTunnelFailure('target-private-name'), 'unavailable');
});
