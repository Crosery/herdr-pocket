import assert from "node:assert/strict";
import test from "node:test";
import { BulkLane } from "../src/bulkLane.ts";
import type { DirectPeer } from "../src/direct.ts";
import { Host } from "../src/host.ts";
import { WebRtcDirectServer } from "../src/webrtc.ts";

function makeMockChannel(label: string) {
  const sent: string[] = [];
  return {
    label,
    readyState: "open" as "open" | "closed",
    bufferedAmount: 0,
    sent,
    send(payload: string) {
      sent.push(payload);
    },
  };
}

function decodeChunks(rawPackets: string[]): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  const partials = new Map<string, { total: number; parts: string[] }>();
  for (const raw of rawPackets) {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.type === "__chunk") {
      const id = String(parsed.id);
      const idx = Number(parsed.idx);
      const total = Number(parsed.total);
      let entry = partials.get(id);
      if (!entry) {
        entry = { total, parts: new Array<string>(total) };
        partials.set(id, entry);
      }
      entry.parts[idx] = String(parsed.part);
      if (entry.parts.filter((p) => typeof p === "string").length === entry.total) {
        partials.delete(id);
        frames.push(JSON.parse(entry.parts.join("")) as Record<string, unknown>);
      }
    } else {
      frames.push(parsed);
    }
  }
  assert.equal(partials.size, 0, "no orphan incomplete __chunk frames should remain");
  return frames;
}

const flushMacro = () => new Promise<void>((resolve) => setImmediate(resolve));

test("BulkLane.cancelStream drops unstarted items for streamKey, skips blocked head before packet 0, and finishes already-started multi-chunk frames", async () => {
  let gateA!: () => void;
  const waitA = new Promise<void>((r) => (gateA = r));
  let gateB!: () => void;
  const waitB = new Promise<void>((r) => (gateB = r));

  const sent: string[] = [];
  const lane = new BulkLane(10_000, () => assert.fail("unexpected bulkLane failure"));

  // Head item for stream "s1" blocked before packet 0.
  lane.push(
    ["s1-head-p0", "s1-head-p1"],
    100,
    (p) => sent.push(p),
    async () => {
      await waitA;
      return true;
    },
    "s1",
  );
  // Queued follow-up for "s1" and an unrelated stream "s2" + untagged RPC.
  lane.push(["s1-q1"], 50, (p) => sent.push(p), async () => true, "s1");
  lane.push(["s2-keep"], 40, (p) => sent.push(p), async () => true, "s2");
  lane.push(["rpc-keep"], 30, (p) => sent.push(p), async () => true);

  assert.equal(lane.bytes, 220);
  const removed = lane.cancelStream("s1");
  assert.equal(removed, 2, "both blocked unstarted head and queued item for s1 are cancelled");
  assert.equal(lane.bytes, 70, "cancelled bytes are released immediately");

  gateA();
  while (lane.bytes > 0) await flushMacro();
  assert.deepEqual(sent, ["s2-keep", "rpc-keep"]);

  // Already-started multi-chunk frame on "s3" must finish packet 1 cleanly while cancelling queued s3 follow-ups.
  const sent2: string[] = [];
  let p0Sent = false;
  lane.push(
    ["s3-p0", "s3-p1"],
    80,
    (p) => {
      sent2.push(p);
      if (p === "s3-p0") p0Sent = true;
    },
    async () => {
      if (p0Sent) await waitB;
      return true;
    },
    "s3",
  );
  lane.push(["s3-queued-drop"], 60, (p) => sent2.push(p), async () => true, "s3");
  lane.push(["s4-keep"], 20, (p) => sent2.push(p), async () => true, "s4");

  await flushMacro();
  assert.equal(p0Sent, true, "packet 0 of s3 already started");
  const removed2 = lane.cancelStream("s3");
  assert.equal(removed2, 1, "only the unstarted queued s3 item is cancelled");
  assert.equal(lane.bytes, 100, "in-flight started s3 (80) + s4 (20) remain accounted");

  gateB();
  while (lane.bytes > 0) await flushMacro();
  assert.deepEqual(sent2, ["s3-p0", "s3-p1", "s4-keep"]);
});

test("WebRtcDirectServer routes ALL terminal_data and terminal_rows frames in strict FIFO order on bulkLane while keeping pongs fast on hp-fast", async () => {
  const server = Object.create(WebRtcDirectServer.prototype) as WebRtcDirectServer;
  (server as unknown as { seq: number }).seq = 0;

  const fastDc = makeMockChannel("hp-fast");
  const bulkDc = makeMockChannel("hp-bulk");
  const rpcDc = makeMockChannel("hp-rpc");
  const active = {
    fastDc,
    bulkDc,
    rpcDc,
    portalDc: null,
    pc: {},
    deviceId: "viewer-1",
    fastRpcIds: new Set<string>(["rpc-fast-1"]),
    closed: false,
    cleanup: () => assert.fail("unexpected cleanup"),
  };
  const peer = (server as unknown as {
    ensureControlPeer: (a: unknown, onDone: () => void) => DirectPeer;
  }).ensureControlPeer(active, () => assert.fail("unexpected disconnect"));

  // Send a large (>16 KiB) seq=1 terminal_rows whole screen followed immediately by small seq=2,3 deltas
  // and a large seq=1 terminal_data followed by small seq=2,3 deltas.
  const largeLines = Array.from({ length: 120 }, (_, i) => `row-${i}-${"x".repeat(200)}`);
  const largeRaw = Buffer.alloc(24 * 1024, 0x41).toString("base64");

  peer.send({ type: "stream_open", id: "s-rows", result: { kind: "terminal" } });
  peer.send({
    type: "stream_event",
    id: "s-rows",
    event: { kind: "terminal_rows", seq: 1, lines: largeLines, cols: 120, rows: 40, at: 1 },
  });
  peer.send({
    type: "stream_event",
    id: "s-rows",
    event: { kind: "terminal_rows", seq: 2, set: [[0, "delta-2"]], at: 2 },
  });
  peer.send({
    type: "stream_event",
    id: "s-rows",
    event: { kind: "terminal_rows", seq: 3, set: [[0, "delta-3"]], at: 3 },
  });
  peer.send({
    type: "stream_event",
    id: "s-raw",
    event: { kind: "terminal_data", seq: 1, data: largeRaw, cols: 120, rows: 40, at: 4 },
  });
  peer.send({
    type: "stream_event",
    id: "s-raw",
    event: { kind: "terminal_data", seq: 2, data: Buffer.from("small-2").toString("base64"), cols: 120, rows: 40, at: 5 },
  });
  peer.send({
    type: "stream_event",
    id: "s-raw",
    event: { kind: "terminal_data", seq: 3, data: Buffer.from("small-3").toString("base64"), cols: 120, rows: 40, at: 6 },
  });

  // Control pong and registered small fast RPC still bypass bulkLane synchronously on hp-fast.
  peer.send({ type: "pong", t: 12345 });
  peer.send({ type: "rpc_result", id: "rpc-fast-1", result: { ok: true } });

  assert.equal(fastDc.sent.length, 2, "only pong and fast rpc_result should use hp-fast");
  assert.equal(JSON.parse(fastDc.sent[0]!).type, "pong");
  assert.equal(JSON.parse(fastDc.sent[1]!).type, "rpc_result");

  // Interactive bufferedBytes excludes bulkLane/hp-bulk.
  const statsBeforeDrain = peer.queueStats!();
  assert.equal(statsBeforeDrain.bufferedBytes, 0);

  // Wait for bulkLane to finish draining all ordered terminal frames onto hp-bulk.
  for (let i = 0; i < 50 && (active as unknown as { bulkLane?: BulkLane }).bulkLane!.bytes > 0; i++) {
    await flushMacro();
  }
  assert.equal((active as unknown as { bulkLane?: BulkLane }).bulkLane!.bytes, 0);

  const decoded = decodeChunks(bulkDc.sent);
  const rowsSeqs = decoded
    .filter((f) => f.type === "stream_event" && f.id === "s-rows")
    .map((f) => (f.event as { seq: number }).seq);
  const rawSeqs = decoded
    .filter((f) => f.type === "stream_event" && f.id === "s-raw")
    .map((f) => (f.event as { seq: number }).seq);

  assert.deepEqual(rowsSeqs, [1, 2, 3], "small terminal_rows deltas must never overtake large seq=1 frame");
  assert.deepEqual(rawSeqs, [1, 2, 3], "small terminal_data chunks must never overtake large seq=1 frame");
  assert.equal(decoded[0]!.type, "stream_open", "stream_open arrives strictly before its stream_events");
});

test("Host cancels stale queued WebRTC stream frames on stream_unsubscribe and in-place stream replacement", async () => {
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "placeholder", deviceId: "host-1", name: "host" },
    log: () => {},
  });

  const hx = host as unknown as {
    agents: Array<Record<string, unknown>>;
    hc: {
      terminals: Map<string, Record<string, unknown>>;
      watch: (addr: string, hist: number, onUpd: (p: unknown) => void, onErr: (e: Error) => void) => Promise<() => void>;
    };
    onDirectFrame: (peer: DirectPeer, frame: Record<string, unknown>) => void;
    handleStreamSubscribe: (
      f: Record<string, unknown>,
      reply?: (x: Record<string, unknown>) => void,
      bufferedBytes?: () => number,
      replyBinary?: unknown,
      cancelStream?: () => void,
    ) => Promise<void>;
  };

  hx.agents = [
    {
      key: "host-1/hc:t1",
      deviceId: "host-1",
      source: "hc",
      localId: "t1",
      harness: "claude-code",
      name: "demo",
      status: "idle",
      updatedAt: Date.now(),
    },
  ];
  hx.hc.terminals.set("t1", { address: "t1", cols: 120, rows: 40 });
  hx.hc.watch = async () => () => {};

  const cancelledIds: string[] = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  const peer: DirectPeer = {
    tag: "webrtc1:",
    deviceId: "phone-1",
    transportKind: "webrtc",
    send: (frame) => sentFrames.push(frame as Record<string, unknown>),
    cancelStream: (wireId) => cancelledIds.push(wireId),
    close: () => {},
  };

  // Subscribe stream "s1" via direct frame.
  hx.onDirectFrame(peer, {
    type: "stream_subscribe",
    id: "s1",
    stream: "terminal",
    params: { agent: "host-1/hc:t1", history: 40, rows: true },
  });
  await flushMacro();
  await flushMacro();

  // In-place stream replacement with the same wire id "s1" from the same viewer must cancel stale queued frames.
  await hx.handleStreamSubscribe(
    {
      type: "stream_subscribe",
      id: "webrtc1:s1",
      from: "phone-1",
      stream: "terminal",
      params: { agent: "host-1/hc:t1", history: 40, rows: true },
    },
    (f) => peer.send(f),
    undefined,
    undefined,
    () => peer.cancelStream!("s1"),
  );
  assert.ok(cancelledIds.includes("s1"), "in-place stream replacement must invoke peer.cancelStream with wire id");

  // Duplicate id from a DIFFERENT viewer must fail with bad_request and NOT cancel phone-1's stream.
  const countBeforeIntruder = cancelledIds.length;
  const intruderReplies: Array<Record<string, unknown>> = [];
  await hx.handleStreamSubscribe(
    {
      type: "stream_subscribe",
      id: "webrtc1:s1",
      from: "phone-other",
      stream: "terminal",
      params: { agent: "host-1/hc:t1", history: 40, rows: true },
    },
    (f) => intruderReplies.push(f),
  );
  assert.equal(cancelledIds.length, countBeforeIntruder, "other viewer duplicate id must not cancel active stream");
  assert.equal((intruderReplies[0]?.error as { code?: string } | undefined)?.code, "bad_request");

  // stream_unsubscribe invokes peer.cancelStream with wire id immediately.
  const countBeforeUnsub = cancelledIds.length;
  hx.onDirectFrame(peer, { type: "stream_unsubscribe", id: "s1" });
  assert.ok(cancelledIds.length > countBeforeUnsub, "stream_unsubscribe must call peer.cancelStream(id)");
  assert.equal(cancelledIds[cancelledIds.length - 1], "s1");

  host.stop();
});
