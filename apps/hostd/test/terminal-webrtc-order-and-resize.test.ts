import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WEBRTC_RPC_CHANNEL, type TerminalRowsEvent } from "@herdr-pocket/protocol";
import { BulkLane } from "../src/bulkLane.ts";
import { HcAdapter } from "../src/hc.ts";
import { HcScreens, type ScreenLines } from "../src/hcscreen.ts";
import { Host } from "../src/host.ts";
import { Screen } from "../src/vt.ts";
import { WEBRTC_BULK_CHANNEL, WEBRTC_FAST_CHANNEL, WebRtcDirectServer } from "../src/webrtc.ts";

const SH = { skip: process.platform === "win32" && "shell-script fakes" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeSubscribable<T = void>() {
  const subs = new Set<(val: T) => void>();
  return {
    subscribe(cb: (val: T) => void) {
      subs.add(cb);
      return { unSubscribe: () => subs.delete(cb) };
    },
    emit(val: T) {
      for (const cb of [...subs]) cb(val);
    },
  };
}

function createFakeReassembler(onFrame: (frame: Record<string, unknown>, channel: string) => void) {
  const partials = new Map<string, { total: number; parts: Array<string | undefined>; received: number }>();
  return (raw: string, channel: string) => {
    let frame = JSON.parse(raw) as Record<string, unknown>;
    if (frame.type === "__chunk") {
      const id = String(frame.id);
      const idx = Number(frame.idx);
      const total = Number(frame.total);
      const part = String(frame.part);
      let entry = partials.get(id);
      if (!entry) {
        entry = { total, parts: new Array(total), received: 0 };
        partials.set(id, entry);
      }
      if (entry.parts[idx] === undefined) {
        entry.parts[idx] = part;
        entry.received += 1;
      }
      if (entry.received < entry.total) return;
      partials.delete(id);
      frame = JSON.parse(entry.parts.join("")) as Record<string, unknown>;
    }
    onFrame(frame, channel);
  };
}

test("BulkLane tracks in-flight head via hasStream and aborts head + queued items via dropStream", async () => {
  let failures = 0;
  const sent: string[] = [];
  let releaseGate!: () => void;
  let gateCalls = 0;
  const gate = new Promise<void>((r) => {
    releaseGate = r;
  });

  const lane = new BulkLane(10_000, () => {
    failures += 1;
  });

  // Push a multi-packet item for stream "s1" that blocks on packet #2, plus a second queued "s1" item and a "s2" item.
  lane.push(
    ["s1-p0", "s1-p1", "s1-p2", "s1-p3"],
    100,
    (p) => sent.push(p),
    async () => {
      gateCalls += 1;
      if (gateCalls === 2) {
        await gate;
        return false; // Even a stalled ready() on an aborted head must not trigger failure()!
      }
      return true;
    },
    "s1",
  );
  lane.push(["s1-queued"], 50, (p) => sent.push(p), async () => true, "s1");
  lane.push(["s2-p0", "s2-p1"], 25, (p) => sent.push(p), async () => true, "s2");

  // Wait one tick so packet #1 sends and packet #2 pauses at `await gate`.
  await new Promise<void>((r) => setImmediate(r));
  assert.deepEqual(sent, ["s1-p0"]);
  assert.equal(lane.hasStream("s1"), true, "in-flight head + queued items must report hasStream('s1') === true");
  assert.equal(lane.hasStream("s2"), true);
  assert.equal(lane.hasStream("s3"), false);
  assert.equal(lane.bytes, 175);

  // Drop stream "s1" while its head is mid-drain.
  const dropped = lane.dropStream("s1");
  assert.equal(dropped, 2, "must drop both the in-flight head and the queued item for 's1'");
  assert.equal(lane.hasStream("s1"), false, "hasStream('s1') must immediately become false after dropStream");
  assert.equal(lane.hasStream("s2"), true, "unrelated stream 's2' must remain intact");
  assert.equal(lane.bytes, 25, "bytes budget must immediately release aborted/dropped 's1' items");

  // Second dropStream call is an idempotent no-op.
  assert.equal(lane.dropStream("s1"), 0);

  releaseGate();
  while (lane.bytes > 0) await new Promise<void>((r) => setImmediate(r));
  await new Promise<void>((r) => setImmediate(r));

  assert.equal(failures, 0, "aborting an in-flight head must never invoke lane failure");
  assert.deepEqual(sent, ["s1-p0", "s2-p0", "s2-p1"], "remaining packets of aborted 's1' must never send; 's2' must drain completely");
  assert.equal(lane.hasStream("s2"), false);
});

test("WebRtcDirectServer preserves strict FIFO [seq=1 (>16KB), seq=2 (<=16KB)] order and cancels bulk frames on stream_unsubscribe", async () => {
  const received: Array<{ channel: string; frame: Record<string, unknown> }> = [];
  const ingest = createFakeReassembler((frame, channel) => {
    received.push({ channel, frame });
  });
  const server = new WebRtcDirectServer({
    hostId: () => "host-order-test",
    onFrame: () => {},
    onClose: () => {},
    chunkedPut: {} as never,
    portalTickets: {} as never,
  });

  try {
    const bulkLow = makeSubscribable();
    const fastMsg = makeSubscribable<string>();
    const rpcMsg = makeSubscribable<string>();
    const bulkMsg = makeSubscribable<string>();

    const bulkDc = {
      id: 5,
      label: WEBRTC_BULK_CHANNEL,
      readyState: "open" as const,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      bufferedAmountLow: bulkLow,
      stateChanged: makeSubscribable<string>(),
      onMessage: bulkMsg,
      send(data: string) {
        bulkDc.bufferedAmount += Buffer.byteLength(data, "utf8");
        ingest(data, WEBRTC_BULK_CHANNEL);
      },
      close() {},
    };
    const fastDc = {
      id: 3,
      label: WEBRTC_FAST_CHANNEL,
      readyState: "open" as const,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      bufferedAmountLow: makeSubscribable(),
      stateChanged: makeSubscribable<string>(),
      onMessage: fastMsg,
      send(data: string) {
        ingest(data, WEBRTC_FAST_CHANNEL);
      },
      close() {},
    };
    const rpcDc = {
      id: 1,
      label: WEBRTC_RPC_CHANNEL,
      readyState: "open" as const,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      bufferedAmountLow: makeSubscribable(),
      stateChanged: makeSubscribable<string>(),
      onMessage: rpcMsg,
      send(data: string) {
        ingest(data, WEBRTC_RPC_CHANNEL);
      },
      close() {},
    };

    const active: Record<string, unknown> = {
      peerId: "p-order-1",
      deviceId: "phone-1",
      pc: {},
      rpcDc,
      fastDc,
      bulkDc,
      portalDc: null,
      fastRpcIds: new Set<string>(),
      closed: false,
      cleanup: () => {
        active.closed = true;
      },
    };

    const srvAny = server as unknown as {
      ensureControlPeer: (a: unknown, onDone: () => void) => import("../src/direct.ts").DirectPeer;
      attachControlChannel: (
        a: unknown,
        dc: unknown,
        lane: "rpc" | "fast" | "bulk",
        touch: () => void,
        onReady: (p: unknown) => void,
        onDone: () => void,
      ) => void;
    };
    const peer = srvAny.ensureControlPeer(active, () => {});
    srvAny.attachControlChannel(active, fastDc, "fast", () => {}, () => {}, () => {});

    // 1. Send seq=1 (>24KB > 16KB fast threshold) followed immediately by small seq=2 and seq=3 (<=16KB).
    const bigLines = Array.from({ length: 160 }, (_, i) => `row-${String(i).padStart(3, "0")} ${"x".repeat(160)}`);
    peer.send({
      type: "stream_event",
      id: "term-s1",
      event: { kind: "terminal_rows", seq: 1, cols: 191, rows: 52, lines: bigLines, at: 1 },
    });
    peer.send({
      type: "stream_event",
      id: "term-s1",
      event: { kind: "terminal_rows", seq: 2, cols: 191, rows: 52, set: [[159, "spinner 1"]], at: 2 },
    });
    peer.send({
      type: "stream_event",
      id: "term-s1",
      event: { kind: "terminal_rows", seq: 3, cols: 191, rows: 52, set: [[159, "spinner 2"]], at: 3 },
    });

    // Wait for BulkLane to drain all three events while bulkDc still holds bufferedAmount > 0.
    while ((active.bulkLane as BulkLane).bytes > 0) await new Promise<void>((r) => setImmediate(r));

    const termS1Events = received
      .filter((r) => r.frame.type === "stream_event" && r.frame.id === "term-s1")
      .map((r) => ({ channel: r.channel, seq: (r.frame.event as { seq: number }).seq }));
    assert.deepEqual(
      termS1Events,
      [
        { channel: WEBRTC_BULK_CHANNEL, seq: 1 },
        { channel: WEBRTC_BULK_CHANNEL, seq: 2 },
        { channel: WEBRTC_BULK_CHANNEL, seq: 3 },
      ],
      "seq=2 and seq=3 must never overtake seq=1 onto hp-fast",
    );

    // 2. While bulkDc.bufferedAmount is STILL > 0 (in-flight on WAN), seq=4 also stays pinned to hp-bulk.
    assert.ok(bulkDc.bufferedAmount > 0);
    peer.send({
      type: "stream_event",
      id: "term-s1",
      event: { kind: "terminal_rows", seq: 4, cols: 191, rows: 52, set: [[159, "spinner 3"]], at: 4 },
    });
    while ((active.bulkLane as BulkLane).bytes > 0) await new Promise<void>((r) => setImmediate(r));
    const seq4 = received.find(
      (r) => r.frame.type === "stream_event" && r.frame.id === "term-s1" && (r.frame.event as { seq: number }).seq === 4,
    );
    assert.equal(seq4?.channel, WEBRTC_BULK_CHANNEL, "while hp-bulk still has buffered bytes in flight, seq=4 stays on hp-bulk");

    // 3. Once hp-bulk fully drains (bufferedAmount === 0), small seq=5 resumes low-latency hp-fast.
    bulkDc.bufferedAmount = 0;
    peer.send({
      type: "stream_event",
      id: "term-s1",
      event: { kind: "terminal_rows", seq: 5, cols: 191, rows: 52, set: [[159, "spinner 4"]], at: 5 },
    });
    const seq5 = received.find(
      (r) => r.frame.type === "stream_event" && r.frame.id === "term-s1" && (r.frame.event as { seq: number }).seq === 5,
    );
    assert.equal(seq5?.channel, WEBRTC_FAST_CHANNEL, "after hp-bulk drains, small interactive delta uses hp-fast");

    // 4. stream_unsubscribe cancels queued/draining bulk frames for abandoned stream immediately.
    const hugeLines = Array.from({ length: 400 }, (_, i) => `abandoned-${i}-${"y".repeat(300)}`);
    peer.send({
      type: "stream_event",
      id: "term-abandoned",
      event: { kind: "terminal_rows", seq: 1, cols: 191, rows: 52, lines: hugeLines, at: 10 },
    });
    peer.send({
      type: "stream_event",
      id: "term-abandoned",
      event: { kind: "terminal_rows", seq: 2, cols: 191, rows: 52, set: [[0, "stale"]], at: 11 },
    });
    assert.equal((active.bulkLane as BulkLane).hasStream("term-abandoned"), true);
    fastMsg.emit(JSON.stringify({ type: "stream_unsubscribe", id: "term-abandoned" }));
    assert.equal((active.bulkLane as BulkLane).hasStream("term-abandoned"), false, "stream_unsubscribe must immediately drop abandoned bulk frames");
    await new Promise<void>((r) => setImmediate(r));
    const deliveredAbandoned = received.filter((r) => r.frame.type === "stream_event" && r.frame.id === "term-abandoned");
    assert.equal(deliveredAbandoned.length, 0, "abandoned stream must not finish draining after stream_unsubscribe");
  } finally {
    server.stop();
  }
});

test("HcScreens.notifySize and HcAdapter size events resize watch() Screen and prevent 20 spinner ticks from duplicating Working lines", SH, async () => {
  // First confirm the root-cause physics directly on vt.ts: an 80-col Screen receiving 110-col spinner redraws duplicates Working!
  const makeWideSpinnerFrame = (tick: number) =>
    `\r\x1b[2K⠋ Working on issue #131 (${"step-".repeat(16)}tick=${String(tick).padStart(2, "0")})\r\n\x1b[2Kstatus bar (${tick})\x1b[1A`;

  const stale80 = new Screen(80, 24, 120);
  for (let i = 1; i <= 20; i++) stale80.write(makeWideSpinnerFrame(i));
  const staleWorkingCount = stale80
    .toText(120)
    .split("\n")
    .filter((l) => l.includes("Working on issue #131")).length;
  assert.ok(staleWorkingCount >= 10, `expected 80-col mismatch to duplicate Working lines, got ${staleWorkingCount}`);

  // Now test real HcScreens.watch() + HcAdapter size notification + openInputEntry size preservation!
  const dir = mkdtempSync(join(tmpdir(), "hc-size-watch-"));
  const bin = join(dir, "hc");
  const attachesLog = join(dir, "attaches.ndjson");
  writeFileSync(attachesLog, "");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const H = 9;
const frame = (ch, kind, p) => { const h = Buffer.alloc(H); h.writeUInt32LE(ch, 0); h[4] = kind; h.writeUInt32LE(p.length, 5); return Buffer.concat([h, p]); };
let buf = Buffer.alloc(0), framed = false, nextCh = 10, watchCh = 0;
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0), kind = buf[4], len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len);
    buf = buf.subarray(H + len);
    if (ch === 0) {
      const m = JSON.parse(p.toString());
      appendFileSync(${JSON.stringify(attachesLog)}, JSON.stringify(m.params) + "\\n");
      const assigned = nextCh++;
      if (m.params.observe) {
        watchCh = assigned;
        // Start observe channel at 80x24; desktop subsequently resizes PTY to 140x40 via hc event (no binary RESIZE on observe channel).
        process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { channel: assigned, terminal: { cols: 80, rows: 24 } } }))));
        process.stdout.write(frame(assigned, 0, Buffer.from("ready\\r\\n")));
      } else {
        process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { channel: assigned, terminal: { cols: m.params.cols, rows: m.params.rows } } }))));
        process.stdout.write(frame(assigned, 0, Buffer.from("ok")));
      }
    } else if (kind === 0 && watchCh && ch !== watchCh) {
      // Echo back 20 wide spinner ticks to the observer channel when triggered via input!
      const cmd = p.toString("utf8");
      if (cmd === "SPIN20") {
        for (let i = 1; i <= 20; i++) {
          const tick = "\\r\\x1b[2K⠋ Working on issue #131 (" + "step-".repeat(16) + "tick=" + String(i).padStart(2, "0") + ")\\r\\n\\x1b[2Kstatus bar (" + i + ")\\x1b[1A";
          process.stdout.write(frame(watchCh, 0, Buffer.from(tick)));
        }
      }
    }
  }
});
`,
  );
  chmodSync(bin, 0o755);

  const hc = new HcAdapter(bin);
  const hcAny = hc as unknown as { screens: HcScreens; onLine: (line: string) => void };
  hc.terminals.set("t1", { address: "t1", cols: 80, rows: 24 });
  const paints: ScreenLines[] = [];
  let stopWatch: (() => void) | null = null;
  try {
    stopWatch = await hcAny.screens.watch(
      "t1",
      120,
      (paint) => paints.push(paint),
      () => {},
    );
    for (let i = 0; i < 40 && paints.length === 0; i++) await wait(20);
    assert.ok(paints.length >= 1);
    assert.equal(paints[paints.length - 1]!.cols, 80);

    // Feed a real herdr-core `size` event into HcAdapter.onLine()!
    hcAny.onLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "size", terminal: "t1", data: { cols: 140, rows: 40 } },
      }),
    );
    assert.equal(hc.terminals.get("t1")?.cols, 140);
    assert.equal(hc.terminals.get("t1")?.rows, 40);

    // Trigger 20 wide spinner ticks via input() WITHOUT passing cols/rows — verifies BOTH openInputEntry preserving knownSizes (140x40) AND watch() Screen staying resized!
    await hcAny.screens.input("t1", "SPIN20");
    for (let i = 0; i < 60; i++) {
      const latest = paints[paints.length - 1];
      if (latest?.text?.includes("tick=20")) break;
      await wait(25);
    }

    const latest = paints[paints.length - 1]!;
    assert.equal(latest.cols, 140, "watch() must update cols to 140 after size event");
    assert.equal(latest.rows, 40, "watch() must update rows to 40 after size event");
    assert.ok(latest.cursor && typeof latest.cursor.x === "number", "watch() paint must expose cursor");
    const workingLines = (latest.text ?? "")
      .split("\n")
      .filter((l) => l.includes("Working on issue #131"));
    assert.equal(
      workingLines.length,
      1,
      `expected exactly 1 Working line after 20 wide spinner ticks at 140x40, got ${workingLines.length}: ${JSON.stringify(workingLines)}`,
    );

    const attaches = readFileSync(attachesLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { observe?: boolean; cols?: number; rows?: number });
    const inputAttach = attaches.find((a) => a.observe === false);
    assert.ok(inputAttach, "expected input attach call");
    assert.equal(inputAttach.cols, 140, "openInputEntry with missing cols must reuse knownSizes (140), never shrink to 80");
    assert.equal(inputAttach.rows, 40, "openInputEntry with missing rows must reuse knownSizes (40), never shrink to 24");
  } finally {
    stopWatch?.();
    hc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Host.terminalPainter forwards cursor metadata on emitted terminal_rows events", () => {
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test-host", directPort: 0 },
    log: () => {},
  });
  try {
    const emitted: unknown[] = [];
    const hostAny = h as unknown as {
      sendStream: (id: string, ev: unknown) => void;
      terminalPainter: (id: string, rows: boolean) => (paint: ScreenLines) => void;
    };
    hostAny.sendStream = (_id, ev) => emitted.push(ev);
    const paint = hostAny.terminalPainter("stream-1", true);
    paint({
      lines: ["$ echo hello", "hello", "$ "],
      cols: 120,
      rows: 36,
      cursor: { x: 2, y: 2, visible: true },
    });
    assert.equal(emitted.length, 1);
    const ev = emitted[0] as TerminalRowsEvent;
    assert.equal(ev.kind, "terminal_rows");
    assert.equal(ev.seq, 1);
    assert.deepEqual(ev.cursor, { x: 2, y: 2, visible: true });
  } finally {
    h.stop();
  }
});
