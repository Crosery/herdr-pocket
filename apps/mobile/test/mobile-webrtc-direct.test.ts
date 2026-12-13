import assert from "node:assert/strict";
import test from "node:test";
const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
async function rejection(pending: Promise<unknown>) {
  try {
    await pending;
  } catch (error) {
    return error;
  }
  throw Error("Expected promise rejection");
}
const protocol = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const hooks = registerHooks({
  resolve(id: string, ctx: { parentURL?: string }, next: (id: string, ctx: object) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocol, ctx);
    if (id.startsWith("./") && ctx.parentURL?.includes("/mobile/src/lib/") && !id.endsWith(".ts"))
      return next(id + ".ts", ctx);
    return next(id, ctx);
  },
});
const { encodeBinaryPortalStreamFrame, WEBRTC_BIN_CHUNK_BYTES, WEBRTC_RPC_CHANNEL, WEBRTC_PORTAL_CHANNEL } =
  await import("@herdr-pocket/protocol");
const { DirectLink, DirectError } = await import("../src/lib/direct.ts");
const { dialMobileRtc, MobileRtcAssembler, MOBILE_RTC_LIMITS } = await import("../src/lib/mobileRtc.ts");
hooks.deregister();

class Channel {
  readyState = "open";
  bufferedAmount = 0;
  binaryType = "";
  writes: string[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  receive(data: unknown) {
    this.onmessage?.({ data });
  }
  close() {
    this.readyState = "closed";
    this.onclose?.();
  }
  send(data: string) {
    this.writes.push(data);
  }
}
const host = "host";
const candidate = "candidate:1 1 udp 3 192.0.2.1 1234 typ host";
class Peer {
  rpc = new Channel();
  portal = new Channel();
  closed = false;
  connectionState = "connected";
  iceGatheringState = "complete";
  localDescription = {
    type: "offer" as const,
    sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=end-of-candidates\r\n",
  };
  onicecandidate: ((ev: { candidate: { candidate: string } | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  welcome: unknown = { type: "welcome", device: host };
  createDataChannel(label: string, options: object) {
    if (label === WEBRTC_RPC_CHANNEL) {
      assert.deepEqual(options, { ordered: true });
      return this.rpc;
    }
    assert.equal(label, WEBRTC_PORTAL_CHANNEL);
    assert.deepEqual(options, { ordered: false });
    return this.portal;
  }
  async createOffer() {
    return this.localDescription;
  }
  async setLocalDescription() {
    for (const line of [candidate, candidate, candidate.replace("192.0.2.1", "198.18.1.1")])
      this.onicecandidate?.({ candidate: { candidate: line } });
    this.onicecandidate?.({ candidate: null });
  }
  async setRemoteDescription() {
    this.rpc.receive(JSON.stringify(this.welcome));
  }
  close() {
    this.closed = true;
  }
}
const answer = { type: "answer" as const, peerId: "session", sdp: "v=0\r\n" };

test("explicit empty ICE stays empty, uses the authenticated offer, and requires the intended device welcome", async () => {
  const peer = new Peer();
  const rtc = await dialMobileRtc(
    host,
    async (offer) => {
      assert.equal(offer.type, "offer");
      assert.equal(offer.sdp.match(/a=candidate:/g)?.length, 1);
      assert.ok(offer.sdp.includes(candidate + "\r\na=end-of-candidates"));
      return answer;
    },
    {
      iceServers: [],
      createPeer: (configuration) => {
        assert.deepEqual(configuration.iceServers, []);
        return peer;
      },
    },
  );
  rtc.close();
  assert.equal(peer.closed, true);
  for (const welcome of [{ type: "welcome" }, { type: "welcome", device: "wrong" }]) {
    const wrong = new Peer();
    wrong.welcome = welcome;
    let attempts = 0;
    const err = await rejection(
      dialMobileRtc(host, async () => answer, {
        createPeer: () => {
          attempts++;
          return wrong;
        },
      }),
    );
    assert.equal((err as { code: string }).code, "forbidden");
    assert.equal(attempts, 1);
    assert.equal(wrong.closed, true);
  }
});

test("one failed ICE pool is closed before a separate alternate pool; cancellation never dials a backup", async () => {
  const peers: Peer[] = [];
  const pools: string[][] = [];
  const rtc = await dialMobileRtc(host, async () => answer, {
    createPeer: (config) => {
      pools.push(config.iceServers.map((s) => s.urls));
      const peer = new Peer();
      if (!peers.length)
        peer.setRemoteDescription = async () => {
          peer.connectionState = "failed";
          peer.onconnectionstatechange?.();
        };
      else assert.equal(peers[0]!.closed, true);
      peers.push(peer);
      return peer;
    },
  });
  assert.equal(peers.length, 2);
  assert.ok(pools.every((pool) => pool.length > 0));
  assert.ok(pools[0]!.every((url) => !pools[1]!.includes(url)));
  rtc.close();
  const controller = new AbortController();
  const waiting = new Peer();
  let attempts = 0;
  const opening = dialMobileRtc(
    host,
    async () => {
      controller.abort();
      return answer;
    },
    {
      signal: controller.signal,
      createPeer: () => {
        attempts++;
        return waiting;
      },
    },
  );
  await rejection(opening);
  assert.equal(attempts, 1);
  assert.equal(waiting.closed, true);
});

test("mobile RTC shares pending RPC, preserves Unicode and treats a partial write as uncertain", async () => {
  const peer = new Peer();
  const rtc = await dialMobileRtc(host, async () => answer, { iceServers: [], createPeer: () => peer });
  let closes = 0;
  const link = DirectLink.fromRtc(host, rtc, {
    onClose: () => {
      closes++;
    },
    onStream: () => {},
  });
  try {
    const text = "消息🌍".repeat(16000);
    const pending = link.call("terminal.send", { text }, 10000);
    const sent = peer.rpc.writes.map((w) => JSON.parse(w));
    assert.ok(sent.length > 1);
    const request = JSON.parse(sent.map((p) => p.part).join(""));
    assert.equal(request.params.text, text);
    const reply = JSON.stringify({ type: "rpc_result", id: request.id, result: "ok" });
    for (const idx of [1, 1, 0])
      peer.rpc.receive(
        JSON.stringify({
          type: "__chunk",
          id: "payload",
          idx,
          total: 2,
          part: idx ? reply.slice(4) : reply.slice(0, 4),
        }),
      );
    assert.equal(await pending, "ok");
    let count = 0;
    peer.rpc.send = () => {
      if (++count === 2) throw Error("closed");
    };
    const e = await rejection(link.call("terminal.send", { text }, 10000));
    assert.ok(e instanceof DirectError && e.uncertain);
    assert.equal(closes, 1);
  } finally {
    link.close();
  }
  assert.equal(closes, 1);
});

function fragments(seq: number, bytes: Uint8Array) {
  const total = Math.ceil(bytes.length / WEBRTC_BIN_CHUNK_BYTES);
  return Array.from({ length: total }, (_, idx) => {
    const slice = bytes.subarray(idx * WEBRTC_BIN_CHUNK_BYTES, (idx + 1) * WEBRTC_BIN_CHUNK_BYTES);
    const out = new Uint8Array(slice.length + 12);
    const view = new DataView(out.buffer);
    out.set([80, 75, 67, 49]);
    view.setUint32(4, seq);
    view.setUint16(8, idx);
    view.setUint16(10, total);
    out.set(slice, 12);
    return out;
  });
}
test("unordered reliable Portal frames survive duplicate, truncated and reversed packets; bounded partials expire", () => {
  let now = 0;
  const parts = new MobileRtcAssembler(() => now);
  const image = Uint8Array.from({ length: WEBRTC_BIN_CHUNK_BYTES * 3 + 10 }, (_, i) => i % 251);
  const meta = { at: 42, width: 320, height: 240, seq: 7, portalId: "p", mime: "image/jpeg" } as const;
  const packets = fragments(1, encodeBinaryPortalStreamFrame("sub", meta, image));
  for (const pkt of [new Uint8Array(0), packets[0]!.slice(0, 13), packets[3]!, packets[3]!, packets[2]!, packets[0]!])
    assert.equal(parts.accept(pkt), null);
  const frame = parts.accept(packets[1]!) as { id: string; event: { seq: number; data: string } };
  assert.equal(frame.id, "sub");
  assert.equal(frame.event.seq, 7);
  assert.equal(frame.event.data, btoa(Array.from(image, (v) => String.fromCharCode(v)).join("")));
  for (let i = 0; i < 5000; i++)
    parts.accept(JSON.stringify({ type: "__chunk", id: "p" + i, idx: 0, total: 2048, part: "x" }));
  assert.ok(parts.pending <= MOBILE_RTC_LIMITS.entries);
  assert.ok(parts.heldBytes <= MOBILE_RTC_LIMITS.bytes);
  now += MOBILE_RTC_LIMITS.ttlMs + 1;
  parts.accept('{"type":"pong"}');
  assert.equal(parts.pending, 0);
  assert.equal(parts.heldBytes, 0);
});

test("congestion before a large write leaves the RPC entirely unsent and the existing link alive", async () => {
  const peer = new Peer();
  const rtc = await dialMobileRtc(host, async () => answer, { iceServers: [], createPeer: () => peer });
  let closed = 0;
  const link = DirectLink.fromRtc(host, rtc, {
    onClose: () => {
      closed++;
    },
    onStream: () => {},
  });
  try {
    peer.rpc.bufferedAmount = MOBILE_RTC_LIMITS.highWater - 1;
    const error = await rejection(link.call("terminal.send", { text: "x".repeat(128000) }, 300));
    assert.equal(peer.rpc.writes.length, 0);
    assert.ok(error instanceof DirectError && !error.uncertain);
    assert.equal(closed, 0);
  } finally {
    link.close();
  }
});

test("a full send buffer defers heartbeat without evicting an otherwise healthy link", async () => {
  const peer = new Peer();
  const rtc = await dialMobileRtc(host, async () => answer, { iceServers: [], createPeer: () => peer });
  const link = DirectLink.fromRtc(host, rtc, { onClose: () => {}, onStream: () => {} });
  try {
    peer.rpc.bufferedAmount = MOBILE_RTC_LIMITS.highWater;
    link.pingNow();
    assert.equal(link.open, true);
    assert.equal(peer.rpc.writes.length, 0);
    peer.rpc.bufferedAmount = 0;
    link.pingNow();
    assert.equal(peer.rpc.writes.length, 1);
  } finally {
    link.close();
  }
});

test("a wrong authenticated WS welcome is an identity failure and cancels every address", async () => {
  const { chacha20poly1305 } = await import("@noble/ciphers/chacha.js");
  const { DirectCipher, DIRECT_FROM_HOST } = await import("../../../packages/protocol/src/index.ts");
  const previous = globalThis.WebSocket;
  const key = new Uint8Array(32);
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    onmessage?: (event: { data: Uint8Array }) => void;
    closed = false;
    constructor() {
      sockets.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  Object.assign(globalThis, { WebSocket: FakeSocket });
  try {
    const opening = DirectLink.open(
      host,
      {
        key: btoa(String.fromCharCode(...key)),
        port: 1234,
        addrs: ["192.0.2.1", "192.0.2.2"],
        ticket: "fixture",
        expiresAt: 1,
      },
      { onClose: () => {}, onStream: () => {} },
    );
    for (const socket of sockets) {
      const cipher = new DirectCipher(
        { seal: (k, n, p) => chacha20poly1305(k, n).encrypt(p), open: () => null },
        key,
        DIRECT_FROM_HOST,
      );
      socket.onmessage?.({ data: cipher.seal(JSON.stringify({ type: "welcome", device: "another" })) });
    }
    const err = await rejection(opening);
    assert.ok(err instanceof DirectError && err.code === "forbidden");
    assert.ok(sockets.every((s) => s.closed));
  } finally {
    globalThis.WebSocket = previous;
  }
});
