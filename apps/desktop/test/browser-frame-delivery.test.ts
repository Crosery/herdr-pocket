import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBinaryPortalStreamFrame } from '@herdr-pocket/protocol';
import { DirectLink } from '../src/lib/direct.ts';
import { createStreamMeter } from '../src/lib/portalFramePipeline.ts';

test('local and WebRTC frame delivery retain the precise packet slice without another image allocation', async () => {
  const pixels = Uint8Array.of(0xff, 0xd8, 1, 2, 3, 0xff, 0xd9);
  const pkt = encodeBinaryPortalStreamFrame('stream', {
    portalId: 'preview', seq: 1, mime: 'image/jpeg', width: 2, height: 1, at: 1,
  }, pixels);
  const owner = new Uint8Array(pkt.length + 16);
  owner.set(pkt, 8);
  for (const kind of ['local', 'webrtc-p2p']) {
    const link = Object.create(DirectLink.prototype);
    let emitted: any;
    link.onDecodedFrame = (frame: any) => { emitted = frame.event; };
    assert.equal(link.decodeAndEmitBinaryFrame(owner.subarray(8, 8 + pkt.length), kind), true);
    assert.equal(emitted.transport, kind);
    assert.equal(emitted.byteLength, pixels.length);
    assert.ok(emitted.rawBytes.buffer === owner.buffer);
    assert.deepEqual(new Uint8Array(await new Blob([emitted.rawBytes]).arrayBuffer()), pixels);
  }
});

test('metrics use bounded storage, publish twice per second and stop waking when idle', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1 });
  const changes: unknown[] = [];
  const meter = createStreamMeter(value => changes.push(value));
  for (let i = 0; i < 100_000; i++) meter.record(1024);
  assert.equal(changes.length, 0);
  t.mock.timers.tick(500);
  assert.deepEqual(changes, [{ fps: 100_000, kbps: 100_000 }]);
  meter.record(2048);
  t.mock.timers.tick(500);
  assert.deepEqual(changes.at(-1), { fps: 1, kbps: 2 });
  t.mock.timers.tick(500);
  assert.deepEqual(changes.at(-1), { fps: 0, kbps: 0 });
  meter.record(1024);
  meter.reset();
  t.mock.timers.tick(86_400_000);
  assert.equal(changes.length, 3);
});

test('a retired decoder cannot consume the next tab’s queued image or update a detached canvas', async () => {
  const { readFileSync } = await import('node:fs');
  const { transpile, ScriptTarget } = await import('typescript');
  const stage = readFileSync(new URL('../src/components/PortalRemoteStage.tsx', import.meta.url), 'utf8');
  const start = stage.indexOf('const startDecode =');
  const end = stage.indexOf('startDecode(incoming);', start);
  assert.ok(start > 0 && end > start);
  // Execute the real decoder closure with an intentionally reordered bitmap decoder.
  const body = transpile(stage.slice(start, end), { target: ScriptTarget.ES2022 });
  const jobs: ((result: any) => void)[] = [];
  const context = {
    decodeSeqRef: { current: 0 }, decodingInFlightRef: { current: false },
    pendingDecodeFrameRef: { current: null as any }, latestSourceRef: { current: null as any },
    itemIdRef: { current: 'tab' }, blankStartedAtRef: { current: null },
    drawCurrentFrameRef: { current: () => {} },
    createImageBitmap: () => new Promise(resolve => jobs.push(resolve)),
  };
  const decode = new Function(...Object.keys(context), body + '\nreturn startDecode;')(...Object.values(context));
  const frame = { rawBytes: new Uint8Array(128), mime: 'image/jpeg' };
  decode(frame);
  context.decodeSeqRef.current++;
  context.decodingInFlightRef.current = false;
  decode(frame);
  context.pendingDecodeFrameRef.current = frame;
  let closed = 0;
  const bitmap = { close() { closed++; } };
  jobs[0](bitmap);
  await Promise.resolve();
  assert.equal(closed, 1);
  assert.equal(jobs.length, 2);
  assert.equal(context.pendingDecodeFrameRef.current, frame);
  jobs[1](bitmap);
  await Promise.resolve();
  assert.equal(jobs.length, 3);
  assert.equal(context.pendingDecodeFrameRef.current, null);
  assert.equal(context.latestSourceRef.current, bitmap);
  assert.doesNotMatch(stage.slice(stage.indexOf('const drawCurrentFrame ='), stage.indexOf('const drawCurrentFrameRef =')), /getBoundingClientRect/);
  assert.match(stage.slice(stage.indexOf('if (leaveTimerRef.current'), stage.indexOf('const mergeMods')), /decodeSeqRef\.current \+= 1/);
});

test('hardware-capable JPEG decoder closes after success and failure and never detaches the shared frame', async () => {
  const { decodePortalJpeg } = await import('../src/lib/portalFramePipeline.ts');
  const raw = Uint8Array.of(11, 12, 13, 14);
  let closed = 0;
  let reject = false;
  const image = { displayWidth: 1, displayHeight: 1 };
  class Decoder {
    constructor(config: any) {
      assert.equal(config.type, 'image/jpeg');
      assert.deepEqual([...config.data], [12, 13]);
      assert.equal(config.transfer, undefined);
    }
    async decode() {
      if (reject) throw Error('unsupported');
      return { image };
    }
    close() { closed++; }
  }
  assert.equal(await decodePortalJpeg(raw.subarray(1, 3), Decoder as any), image);
  reject = true;
  await assert.rejects(decodePortalJpeg(raw.subarray(1, 3), Decoder as any), /unsupported/);
  assert.equal(closed, 2);
  assert.equal(raw.byteLength, 4);
});

test('hidden browser tabs detach decoded canvas surfaces, retaining the encoded preview for reactivation', async () => {
  const { readFileSync } = await import('node:fs');
  const pane = readFileSync(new URL('../src/components/AiBrowserTabPane.tsx', import.meta.url), 'utf8');
  assert.match(pane, /hasLiveSession && \(!active \|\| docHidden\) \? null : hasLiveSession \? \(\s*<PortalRemoteStage/);
  const client = readFileSync(new URL('../src/lib/portalClient.ts', import.meta.url), 'utf8');
  assert.match(client, /bytes\.subarray\(metaEnd\)/);
});
