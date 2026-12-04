import assert from "node:assert/strict";
import test from "node:test";
import { Relay } from "../src/server.ts";
import { seeded } from "../../../tests/_seed.ts";

test("relay subscriptions use connection-local ids and recover after a dropped stream event", async () => {
  const relay = new Relay({ dbPath: ":memory:", connBufferBytes: 1024, log: () => {} });
  function peer(kind: "viewer" | "host", name: string) {
    const { device, token } = relay.store.createDevice({ kind, name });
    const frames: Array<{ type: string; id: string; event?: { seq: number } }> = [];
    return {
      device,
      token,
      frames,
      ws: {
        readyState: 1,
        bufferedAmount: 0,
        send(raw: string) {
          frames.push(JSON.parse(raw));
        },
        terminate() {
          this.readyState = 3;
        },
      },
    };
  }
  const host = peer("host", "host"),
    viewers = [peer("viewer", "left"), peer("viewer", "right")];
  // Exercise real relay dispatch and SQLite; replace only WebSocket I/O with synchronous queues.
  type Peer = ReturnType<typeof peer>;
  const router = relay as unknown as {
    hostConns: Map<string, Peer>;
    viewerConns: Map<string, Set<Peer>>;
    onFrame(c: Peer, frame: unknown): void;
    endStreams(c: Peer): void;
  };
  router.hostConns.set(host.device.id, host);
  viewers.forEach((v) => router.viewerConns.set(v.device.id, new Set([v])));
  const pick = seeded(2381),
    open = new Map<number, string>();
  try {
    for (let i = 0; i < 900; i++) {
      const j = pick(2),
        viewer = viewers[j]!,
        op = pick(7),
        wire = open.get(j);
      if (op === 0) {
        const old = viewer.token;
        viewer.token = relay.store.rotateDeviceToken(viewer.device.id)!.token;
        assert.equal(relay.store.deviceByToken(old), null);
        assert.equal(relay.store.deviceByToken(viewer.token)?.id, viewer.device.id);
        assert.equal(relay.store.deviceByToken(viewers[1 - j]!.token)?.id, viewers[1 - j]!.device.id);
      } else if (!wire) {
        router.onFrame(viewer, {
          type: "stream_subscribe",
          id: "view",
          to: host.device.id,
          stream: "terminal",
          params: {},
        });
        const msg = host.frames.pop()!;
        assert.equal(msg.type, "stream_subscribe");
        assert.notEqual(msg.id, open.get(1 - j));
        open.set(j, msg.id);
      } else if (op === 1 || op === 2) {
        if (op === 1) router.onFrame(viewer, { type: "stream_unsubscribe", id: "view" });
        else router.endStreams(viewer);
        const msg = host.frames.pop()!;
        assert.equal(msg.id, wire);
        assert.equal(msg.type, "stream_unsubscribe");
        open.delete(j);
      } else {
        const blocked = op === 3;
        viewer.ws.bufferedAmount = blocked ? 1200 : 0;
        const sizes = viewers.map((v) => v.frames.length);
        router.onFrame(host, { type: "stream_event", id: wire, event: { kind: "alive", seq: i } });
        assert.equal(viewer.frames.length, sizes[j]! + (blocked ? 0 : 1));
        assert.equal(viewers[1 - j]!.frames.length, sizes[1 - j]);
        if (!blocked)
          assert.deepEqual(viewer.frames.at(-1), {
            type: "stream_event",
            id: "view",
            event: { kind: "alive", seq: i },
          });
        viewer.ws.bufferedAmount = 0;
      }
    }
  } finally {
    await relay.close();
  }
});
