import assert from "node:assert/strict";
import test from "node:test";
import { Host } from "../src/host.ts";
import { seeded } from "../../../tests/_seed.ts";

test("portal subscription generations never repaint a reopened view with its previous capture", async () => {
  const pick = seeded(3817),
    pending: Array<(ev: unknown) => void> = [],
    received: number[] = [];
  let buffered = 0,
    active = -1,
    first = true;
  const host = Object.assign(Object.create(Host.prototype), {
    opts: { allow: ["viewer"] },
    streamStops: new Map(),
    streamMeta: new Map(),
    streamReply: new Map(),
    streamPeerBufferedBytes: new Map(),
    streamSentPortalFrame: new Set(),
    note() {},
    who: (s: string) => s,
    send() {
      throw Error("no relay fallback expected");
    },
    portal: {
      listPortals: () => [],
      subscribe(_id: string, _p: unknown, cb: (ev: unknown) => void) {
        pending.push(cb);
        return () => {};
      },
    },
  });
  async function open() {
    await host.handleStreamSubscribe(
      { type: "stream_subscribe", id: "view", from: "viewer", stream: "portal", params: {} },
      (f: { type: string; event?: { seq: number } }) => {
        if (f.event) received.push(f.event.seq);
      },
      () => buffered
    );
    active = pending.length - 1;
    first = true;
  }
  await open();
  await open();
  for (let i = 0; i < 600; i++) {
    if (pick(6) === 0) {
      host.stopStream("view");
      active = -1;
    }
    if (active < 0 || pick(4) === 0) await open();
    const source = pick(2) ? active : pick(pending.length);
    buffered = pick(2) ? 0 : 400 * 1024;
    const count = received.length,
      willSend: boolean = source === active && (first || buffered === 0);
    pending[source]!({ kind: "portal_frame", seq: i + 2, data: "YQ==" });
    assert.equal(received.length, count + Number(willSend), `step ${i}, source ${source}, live ${active}`);
    if (willSend) first = false;
  }
});
