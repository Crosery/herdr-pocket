import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { UnifloAdapter } from "../src/uniflo.ts";
import { parseStreamRecord, UNIFLO_JSON_WORKER_BYTES } from "../src/unifloTransport.ts";
import { consumeLiveStream, HOST_FRAME_LIMIT_BYTES, parseLiveFrame, UnifloFramer } from "../src/unifloStream.ts";

const session = "codex:stream";
const message = (seq: number, text = "分帧") => ({ type: "event", seq, event: {
  id: String(seq), pos: String(seq), ts: seq, kind: "assistant_message", session, text,
} });
const frame = (seq: number, line = "\n", text?: string) =>
  ["id: " + seq, "data: " + JSON.stringify(message(seq, text)), "", ""].join(line);

function source(t: TestContext) {
  let buffers: Uint8Array[] = [];
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(c) { for (const b of buffers) c.enqueue(b); c.close(); },
  })));
  return async (parts: Uint8Array[], cancelOnFirst = false) => {
    const u = new UnifloAdapter();
    const signal = new AbortController();
    const events: (ConvEvent | null)[] = [];
    buffers = parts;
    u["known"].set(session, session);
    u.onStreamDisconnected = () => signal.abort();
    u.onEvents(session, event => {
      events.push(event);
      if (cancelOnFirst) signal.abort();
    });
    try {
      await u["watch"](signal.signal);
      return { events, seq: u["lastStreamSeq"] };
    } finally { signal.abort(); u.stop(); }
  };
}

test("arbitrary UTF-8 splits, CR/LF variants, comments, id-only cursor fallback and a trailing fragment", async t => {
  const read = source(t);
  const withoutSeq = message(4);
  const chunks = Buffer.from("\ufeff: ignore\r\n\r\n" + frame(1, "\r") + frame(2, "\r\n") + frame(3) +
    'id: 4\nevent: event\ndata: {"type":"event",\ndata: "event":' + JSON.stringify(withoutSeq.event) + "}\n\n" +
    frame(3) + frame(5).trimEnd());
  // xorshift32 deterministic cuts including every individual UTF-8 byte.
  let x = 0x9e3779b9;
  for (let width = 1; width <= chunks.length; width *= 2) {
    const pieces: Buffer[] = [];
    for (let from = 0; from < chunks.length;) {
      x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
      const n = 1 + ((x >>> 0) % width);
      pieces.push(chunks.subarray(from, from + n));
      from += n;
    }
    const { events, seq } = await read(pieces);
    assert.equal(seq, 4);
    assert.deepEqual(events.map(e => [e?.id, e && "text" in e ? e.text : null]), ["1","2","3","4"].map(id => [id, "分帧"]));
  }
});

test("aborting a live watch inside a callback cannot deliver another event in the same chunk", async t => {
  const { events, seq } = await source(t)([Buffer.from(frame(1) + frame(2))], true);
  assert.deepEqual(events.map(e => e?.id), ["1"]);
  assert.equal(seq, 1);
});

test("a worker-sized live message must leave the main parser, send one page invalidation and retain ordering", async t => {
  const read = source(t);
  let workers = 0;
  const count = () => { workers++; };
  process.on("worker", count);
  t.after(() => { process.off("worker", count); });
  const parts = [frame(1), "data: ", " ".repeat(UNIFLO_JSON_WORKER_BYTES), JSON.stringify(message(2, "x".repeat(UNIFLO_JSON_WORKER_BYTES))), "\n", "\n", frame(3)];
  const { events, seq } = await read(parts.map(s => Buffer.from(s)));
  assert.deepEqual(events.map(e => e?.id ?? null), ["1", null, "3"]);
  assert.equal(seq, 3);
  assert.equal(workers, 1);
});

test("an overflow drains until a blank line, never parses an injected suffix, and resumes at the next full record", () => {
  const valid = Buffer.from(frame(1));
  const budget = valid.length - 1; // the empty line is the delimiter, not part of the frame
  const invalid = Buffer.from("data: " + "x".repeat(budget) + "\r\n" + frame(2, "\r\n"));
  const wire = Buffer.concat([valid,invalid,valid]);
  for (const step of [1, budget, budget + 1, wire.length]) {
    const framer = new UnifloFramer(budget);
    const seen = [];
    for (let at = 0; at < wire.length; at += step) {
      for (const packet of framer.push(wire.subarray(at, at + step))) {
        if (packet.kind === "overflow") seen.push(packet.kind);
        else {
          assert.equal(packet.length, budget);
          seen.push(parseLiveFrame(Buffer.concat(packet.parts).toString())?.frameIdSeq);
        }
      }
    }
    assert.deepEqual(seen, [1,"overflow",1]);
  }
});

test("a cancelled parser cannot publish its result or pull the next fragment; small records stay synchronous", async () => {
  const controller = new AbortController();
  const wire = Buffer.from(frame(1));
  const first = parseStreamRecord({ kind: "frame", parts: [wire], length: wire.length }, controller.signal);
  assert.equal(first instanceof Promise, false);
  assert.equal((await first)?.data.seq, 1);
  let pulled = 0, accepted = 0, parsed = 0;
  async function* feed() {
    pulled++; yield wire;
    pulled++; yield wire;
  }
  await consumeLiveStream(feed(), controller.signal, async () => {
    parsed++;
    controller.abort();
    return { data: message(1) };
  }, () => { accepted++; });
  assert.deepEqual({ pulled, parsed, accepted }, { pulled: 1, parsed: 1, accepted: 0 });
});

test("a sustained replay yields to unrelated work before the last frame; no frame is coalesced", async t => {
  // Advance a whole display frame per clock sample, independent of CPU speed.
  let now = 0;
  t.mock.method(performance, "now", () => now += 1000 / 60);
  const ctrl = new AbortController();
  let io = false, count = 0, ioAtLast = false;
  const wire = Buffer.from(frame(1));
  const replay = Buffer.from(frame(1).repeat(Math.ceil(UNIFLO_JSON_WORKER_BYTES / wire.length)));
  setImmediate(() => { io = true; });
  async function* backlog() { yield replay; }
  await consumeLiveStream(backlog(), ctrl.signal, parseStreamRecord, e => {
    assert.equal(e?.frameIdSeq, 1);
    count++; ioAtLast = io;
  });
  assert.equal(count, replay.length / wire.length);
  assert.equal(ioAtLast, true);
});

test("the real live reader signals a gap for a frame over the host limit, then accepts a new lower cursor", async t => {
  const { events, seq } = await source(t)([Buffer.from(frame(2)), Buffer.alloc(HOST_FRAME_LIMIT_BYTES + 1, 0x20),
    Buffer.from("\n\n" + frame(1))]);
  assert.deepEqual(events.map(e => e?.id ?? null), ["2", null, "1"]);
  assert.equal(seq, 1);
});

test("an invalid worker-sized record does not hide the next valid one", async t => {
  const { events, seq } = await source(t)([Buffer.from("data: ["), Buffer.alloc(UNIFLO_JSON_WORKER_BYTES, 0x20),
    Buffer.from("\n\n" + frame(1))]);
  assert.deepEqual(events.map(e => e?.id), ["1"]);
  assert.equal(seq, 1);
});

test("a CRLF split between data fields is not an early blank delimiter", async t => {
  const parts = ["data: {\"type\":\"event\",\r", "\ndata: \"event\":" + JSON.stringify(message(1).event),
    ",\"seq\":1}\r", "\n\r", "\n"];
  const { events } = await source(t)(parts.map(s => Buffer.from(s)));
  assert.deepEqual(events.map(e => e?.id), ["1"]);
});

test("overflow drops retained storage immediately even when the peer never closes the record", () => {
  const part = Buffer.from("data: fragment");
  const framer = new UnifloFramer(part.length);
  assert.deepEqual([...framer.push(part)], []);
  assert.deepEqual([...framer.push(part)], []);
  assert.equal(framer["tail"], undefined);
  assert.equal(framer["blocks"].length, 0);
});

test("cancellation after delivery prevents even parsing the next same-chunk record", async () => {
  const ctrl = new AbortController();
  let parsed = 0;
  async function* pair() { yield Buffer.from(frame(1) + frame(2)); }
  await consumeLiveStream(pair(), ctrl.signal, () => {
    parsed++;
    return { data: message(parsed) };
  }, () => ctrl.abort());
  assert.equal(parsed, 1);
});
