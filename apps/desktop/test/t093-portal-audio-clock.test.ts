import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  PORTAL_AUDIO_BYTES, PORTAL_AUDIO_ENCODING, PORTAL_AUDIO_FRAMES, PORTAL_AUDIO_RATE,
} from "@herdr-pocket/protocol";
import { createPortalAudioOutput } from "../src/lib/portalAudio.ts";

const span = PORTAL_AUDIO_FRAMES / PORTAL_AUDIO_RATE;
const sample = 1 / PORTAL_AUDIO_RATE;
const owner = {
  server: "https://pocket.example.com", viewer: "viewer",
  item: { id: "page", hostId: "source", kind: "browser" as const,
    audio: PORTAL_AUDIO_ENCODING, createdAt: 0, canInteract: true },
};
function clock() {
  let now = 0;
  let receive: (event: unknown) => void;
  const nonce = randomUUID();
  const scheduled: { at: number; end: number; mark: number }[] = [];
  const runtime = createPortalAudioOutput({
    read: () => ({ ...owner, host: { id: owner.item.hostId, kind: "host", online: true },
      visible: true, reachable: true }),
    observe: () => () => {},
    report: () => {},
    nonce: () => nonce,
    subscribe(_host, _stream, _params, onEvent) { receive = onEvent; return () => {}; },
    deadline: () => () => {},
    context: () => ({
      state: "running", get currentTime() { return now; },
      createBuffer() {
        const data = new Float32Array(PORTAL_AUDIO_FRAMES);
        return { getChannelData: () => data };
      },
      createBufferSource() {
        const slot = { at: 0, end: 0, mark: 0 };
        return {
          buffer: null as AudioBuffer | null,
          start(t: number) {
            slot.at = t;
            slot.end = t + span;
            slot.mark = this.buffer!.getChannelData(0)[0]! * 32768;
            scheduled.push(slot);
          },
          stop() { slot.end = Math.min(slot.end, now); },
          connect() {}, disconnect() {},
        };
      },
      async close() {},
    }) as unknown as AudioContext,
  });
  runtime.start(owner);
  return {
    send(seq: number, arrival: number) {
      now = arrival;
      const data = Buffer.alloc(PORTAL_AUDIO_BYTES);
      data.writeInt16LE(seq, 0);
      receive({ kind: "portal_audio", audioNonce: nonce, portalId: owner.item.id,
        seq, state: "pcm", pcm: data.toString("base64") });
    },
    audible: () => scheduled.filter(s => s.end > s.at),
    stop: () => runtime.stop(),
  };
}

// The clock deliberately does not dispatch onended, as happens on a busy UI thread.
test("连续一到四块合批不丢帧、不重置排期，延迟回调不造成间隙", () => {
  for (const batch of [1, 2, 3, 4]) {
    const c = clock();
    const count = Math.ceil(2 / span);
    for (let i = 0; i < count; ++i) c.send(i + 1, Math.floor(i / batch) * span * batch);
    const played = c.audible();
    assert.equal(played.length, count, "batch " + batch);
    played.forEach(({ at, end, mark }, i) => {
      assert.equal(mark, i + 1);
      assert.ok(Math.abs(at - (i + 1) * span) <= sample);
      assert.ok(Math.abs(end - at - span) <= sample);
    });
    c.stop();
  }
});

test("超预算丢最旧未播块，正在播放的头部不断，最新块不持续堆积", () => {
  const c = clock();
  c.send(1, 0);
  const start = span * 1.5;
  const total = Math.ceil(1 / span);
  for (let i = 2; i <= total; ++i) c.send(i, start);
  const live = c.audible();
  assert.equal(live[0]!.end, span * 2);
  assert.deepEqual(live.map(s => s.mark), [1, total - 2, total - 1, total]);
  assert.ok(live.at(-1)!.end <= start + 4 * span);
  assert.ok(live.slice(1).every((s, i) => Math.abs(s.at - live[i]!.end) <= sample));
  c.stop();
  assert.ok(c.audible().every(s => s.end <= start));
});
