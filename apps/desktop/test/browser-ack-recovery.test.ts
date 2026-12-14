import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { DIRECT_FROM_HOST, DirectCipher, jsChaCha20Poly1305 } from "@herdr-pocket/protocol";
import { localHostIdStore } from "../src/lib/fonts.ts";
import { resetPortalClientStateForTest, subscribePortalFrames } from "../src/lib/portalClient.ts";
import { getDirectLink, rpcCall, startRelayLink, stopRelayLink } from "../src/lib/relay.ts";
import { settingsStore } from "../src/lib/store.ts";

// Keep the real subscription, router, timeout and encrypted DirectLink. Drop complete
// application RPCs *after* decryption so packet loss does not break nonce ordering.
async function fixture(t: TestContext, route: "lan-p2p" | "relay" = "lan-p2p") {
  const clock = t.mock.timers;
  clock.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 0, 1) });
  const host = "host-a";
  const portalId = "browser";
  const key = randomBytes(32);
  const cipher = new DirectCipher(jsChaCha20Poly1305, key, DIRECT_FROM_HOST);
  const attempts: Array<{ id: string; seq: number; direct: boolean }> = [];
  const delivered: number[] = [];
  const otherInputs: string[] = [];
  let mode: "request" | "reply" | "ok" = "ok";
  let relay!: Socket;
  let stream!: Socket;
  let streamId = "";
  class Socket {
    static OPEN = 1;
    bufferedAmount = 0;
    readyState = 1;
    direct: boolean;
    onmessage?: (ev: { data: string | Uint8Array }) => void;
    onopen?: () => void;
    constructor(url: string) {
      this.direct = url.includes("/v1/direct?");
      if (this.direct) queueMicrotask(() => this.receive({ type: "welcome", device: host }));
      else relay = this;
    }
    receive(frame: object) {
      const text = JSON.stringify(frame);
      this.onmessage?.({ data: this.direct ? cipher.seal(text) : text });
    }
    reply(id: string, result: object = {}) {
      this.receive({ type: "rpc_result", id, result });
    }
    send(data: string | Uint8Array) {
      const f = JSON.parse(typeof data === "string" ? data : cipher.open(data)!);
      if (f.type === "ping") queueMicrotask(() => this.receive({ type: "pong", t: f.t }));
      if (f.type === "stream_subscribe" && f.stream === "portal") {
        stream = this;
        streamId = f.id;
        queueMicrotask(() => this.receive({ type: "stream_open", id: f.id, result: { live: true } }));
      }
      if (f.type !== "rpc") return;
      if (f.method === "portal.input") {
        const input = f.params.input;
        if (input.type !== "ack") {
          otherInputs.push(input.type);
          return;
        }
        attempts.push({ id: f.id, seq: input.seq, direct: this.direct });
        if (mode === "request") return;
        delivered.push(input.seq);
        if (mode === "reply") return;
      }
      const offer = {
        port: 7499,
        addrs: route === "relay" ? [] : ["192.0.2.8"],
        ticket: "fixture",
        key: key.toString("base64"),
        expiresAt: Date.now() + 60_000,
      };
      queueMicrotask(() => this.reply(f.id, f.method === "direct.offer" ? offer : { spaces: [], agents: [] }));
    }
    close() {
      this.readyState = 3;
    }
  }
  const ws = globalThis.WebSocket;
  const local = localHostIdStore.get();
  const { server, notifications } = settingsStore.get();
  const address = "http://pocket.example.com";
  let stop: (() => void) | undefined;
  t.after(() => {
    stop?.();
    stopRelayLink();
    resetPortalClientStateForTest();
    globalThis.WebSocket = ws;
    localHostIdStore.set(local);
    settingsStore.set({ server, notifications });
  });
  resetPortalClientStateForTest();
  settingsStore.set({ server: address, notifications: false });
  localHostIdStore.set(null);
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  t.mock.method(globalThis, "fetch", async () => Response.json({ items: [], state: {} }));
  startRelayLink(address, "fixture");
  relay.onopen?.();
  relay.receive({ type: "welcome", serverVersion: "0.0.1" });
  relay.receive({
    type: "snapshot",
    devices: [{ id: host, name: host, platform: "linux", online: true, kind: "host" }],
    agents: [],
  });
  await settle();
  stop = subscribePortalFrames(host, portalId);
  await settle();
  assert.equal(stream?.direct, route !== "relay");
  const emit = (seq: number) =>
    stream.receive({
      type: "stream_event",
      id: streamId,
      event: {
        kind: "portal_frame",
        portalId,
        seq,
        transport: route,
        data: "AA==",
        width: 320,
        height: 240,
        mime: "image/jpeg",
        at: Date.now(),
      },
    });
  const tick = async (ms: number) => {
    clock.tick(ms);
    await settle();
  };
  return {
    host,
    portalId,
    attempts,
    delivered,
    otherInputs,
    emit,
    tick,
    stop,
    drop: (next: typeof mode) => {
      mode = next;
    },
    reply: (i: number) => stream.reply(attempts[i]!.id),
    seqs: () => attempts.map((a) => a.seq),
  };
}

for (const route of ["lan-p2p", "relay"] as const) {
  for (const loss of ["request", "reply"] as const) {
    test(`${route} retires a lost frame ACK ${loss} within one host probe and sends only the newest received sequence`, async (t) => {
      const f = await fixture(t, route);
      f.emit(2);
      await settle();
      f.drop(loss);
      f.emit(4);
      f.emit(5);
      await settle();
      assert.deepEqual(f.seqs(), [2, 4], "only one ACK in flight");
      f.drop("ok");
      await f.tick(400);
      assert.deepEqual(f.seqs(), [2, 4, 5], "do not block on the four-second interactive RPC deadline");
      assert.deepEqual(f.delivered, loss === "request" ? [2, 5] : [2, 4, 5]);
      assert.ok(
        f.attempts.every((a) => a.direct === (route !== "relay")),
        "feedback must not evict or reroute a healthy link",
      );
      f.drop("reply");
      f.emit(7);
      for (let seq = 8; seq <= 2048; seq++) f.emit(seq);
      f.reply(1);
      await settle();
      assert.deepEqual(f.seqs(), [2, 4, 5, 7], "a late reply cannot free the new request");
      f.reply(3);
      await settle();
      assert.deepEqual(f.seqs(), [2, 4, 5, 7, 2048]);
      f.emit(2049);
      f.stop();
      await f.tick(8000);
      assert.deepEqual(f.seqs(), [2, 4, 5, 7, 2048]);
    });
  }
}

test("sustained ACK loss backs off without falsely evicting the link or replaying real input", async (t) => {
  const f = await fixture(t);
  const link = getDirectLink(f.host)!;
  f.drop("reply");
  for (let seq = 1; seq <= 120; seq++) {
    f.emit(seq);
    await f.tick(50);
    assert.equal(getDirectLink(f.host), link);
    assert.equal(link.isCongested(), false);
  }
  assert.ok(f.attempts.length >= 3 && f.attempts.length < 12, "loss must neither stall nor fan out");
  assert.ok(f.attempts.every((a) => a.direct));
  f.drop("ok");
  f.emit(121);
  for (let i = 0; i < 6; i++) await f.tick(400);
  assert.equal(f.seqs().at(-1), 121);
  const n = f.attempts.length;
  f.emit(122);
  await settle();
  assert.equal(f.attempts.length, n + 1, "success resets the backoff");
  const wheel = rpcCall(
    f.host,
    "portal.input",
    { portalId: f.portalId, input: { type: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 1 } },
    2000,
  );
  const rejected = assert.rejects(wheel, { code: "timeout" });
  await f.tick(1999);
  assert.equal(link.isCongested(), false);
  // Inspect the penalty before the queued reply to the liveness ping clears it.
  t.mock.timers.tick(1);
  assert.equal(link.isCongested(), true, "ordinary RPCs still carry a stall penalty");
  await rejected;
  assert.deepEqual(f.otherInputs, ["wheel"]);
  assert.equal(link.isCongested(), false, "the next pong clears that penalty");
});

for (const route of ["lan-p2p", "relay"] as const) {
  test(`${route} retires an old frame receipt on wake without waiting for unrelated RPC grace`, async (t) => {
    const f = await fixture(t, route);
    f.drop("reply");
    f.emit(2);
    f.emit(4);
    await settle();
    f.drop("ok");
    const now = Date.now.bind(Date);
    t.mock.method(Date, "now", () => now() + 365 * 24 * 60 * 60 * 1000);
    await f.tick(4000);
    assert.deepEqual(f.seqs(), [2, 4]);
    assert.ok(f.attempts.every((a) => a.direct === (route !== "relay")));
  });
}
