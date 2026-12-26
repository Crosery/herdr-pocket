import assert from "node:assert/strict";
import test from "node:test";
import { startRelayLink, stopRelayLink, subscribeStream } from "../src/lib/relay.ts";
import {
  FALLBACK_SCREEN_CLEAR_PREFIX,
  classifyTerminalDataSeq,
  formatFallbackScreenWrite,
} from "../src/lib/terminalSeq.ts";

test("classifyTerminalDataSeq enforces strict monotonic seq starting at 1 and flags stale/out-of-order vs gap", () => {
  // Initial stream event must start at seq === 1.
  assert.equal(classifyTerminalDataSeq(null, 1), "ok");
  assert.equal(classifyTerminalDataSeq(null, 2), "gap");
  assert.equal(classifyTerminalDataSeq(null, 0), "gap");
  assert.equal(classifyTerminalDataSeq(null, 10), "gap");

  // Active stream: exact next is ok, forward jump is gap, duplicate or late is stale_or_ooo.
  assert.equal(classifyTerminalDataSeq(1, 2), "ok");
  assert.equal(classifyTerminalDataSeq(5, 6), "ok");
  assert.equal(classifyTerminalDataSeq(5, 7), "gap");
  assert.equal(classifyTerminalDataSeq(5, 5), "stale_or_ooo");
  assert.equal(classifyTerminalDataSeq(5, 4), "stale_or_ooo");
  assert.equal(classifyTerminalDataSeq(5, 1), "stale_or_ooo");
});

test("formatFallbackScreenWrite resets SGR and clears both viewport (2J) and scrollback (3J) before writing lines", () => {
  assert.equal(FALLBACK_SCREEN_CLEAR_PREFIX, "\x1b[0m\x1b[2J\x1b[3J\x1b[H");
  const out = formatFallbackScreenWrite(["line-a", "line-b"]);
  assert.equal(out, "\x1b[0m\x1b[2J\x1b[3J\x1b[Hline-a\r\nline-b");
});

test("SocketClient drops duplicate/out-of-order terminal_data without rewinding seq and resyncs on missing seq=1 or forward gap", () => {
  type FakeWsInstance = {
    url: string;
    readyState: number;
    sent: string[];
    onopen: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: { code: number; reason: string }) => void) | null;
    send: (data: string) => void;
    close: () => void;
  };

  const instances: FakeWsInstance[] = [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    url: string;
    readyState = 0;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    constructor(url: string) {
      this.url = url;
      instances.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }

  const g = globalThis as Record<string, unknown>;
  const origWs = g.WebSocket;
  const origFetch = g.fetch;
  g.WebSocket = FakeWebSocket;
  g.fetch = async () => new Response(JSON.stringify({ items: [], state: {} }), { status: 200 });

  let unsub: (() => void) | undefined;
  try {
    startRelayLink("https://pocket.example.com", "placeholder-token-issue131");
    const ws = instances[0]!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen?.();
    ws.onmessage?.({
      data: JSON.stringify({
        type: "welcome",
        device: { id: "desk-1", name: "Desktop", kind: "desktop", platform: "web", online: true },
        serverVersion: "0.3.46",
      }),
    });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "snapshot",
        devices: [{ id: "host-1", name: "Host", kind: "host", platform: "darwin", online: true }],
        agents: [],
      }),
    });

    const deliveredSeqs: number[] = [];
    unsub = subscribeStream(
      "host-1",
      "terminal",
      { agent: "host-1/hc:t1", raw: true, cols: 80, rows: 24, history: 600 },
      (ev) => {
        const rec = ev as { kind?: string; seq?: number };
        if (rec?.kind === "terminal_data" && typeof rec.seq === "number") deliveredSeqs.push(rec.seq);
      },
    );

    const sentFrames = () =>
      ws.sent.map((raw) => JSON.parse(raw) as { type: string; id?: string; to?: string });
    const getLatestSubId = () =>
      [...sentFrames()].reverse().find((f) => f.type === "stream_subscribe" && f.to === "host-1")?.id;

    const subId1 = getLatestSubId();
    assert.ok(subId1);
    ws.onmessage?.({ data: JSON.stringify({ type: "stream_open", id: subId1, result: { kind: "terminal", raw: true } }) });

    // 1. Missing seq=1 (first frame arrives with seq=2) triggers immediate full resync.
    const subsBeforeMissingFirst = sentFrames().filter((f) => f.type === "stream_subscribe").length;
    ws.onmessage?.({
      data: JSON.stringify({
        type: "stream_event",
        id: subId1,
        event: { kind: "terminal_data", seq: 2, data: Buffer.from("skip-1").toString("base64"), cols: 80, rows: 24, at: 1 },
      }),
    });
    assert.deepEqual(deliveredSeqs, [], "missing seq=1 frame must not be delivered");
    const subsAfterMissingFirst = sentFrames().filter((f) => f.type === "stream_subscribe").length;
    assert.ok(subsAfterMissingFirst > subsBeforeMissingFirst, "missing seq=1 must trigger resubscribeSingleStream");

    // 2. Fresh stream opens; delivers seq=1, seq=2; late/duplicate seq=2 and seq=1 are dropped cleanly without rewinding seq.
    const subId2 = getLatestSubId();
    assert.ok(subId2);
    ws.onmessage?.({ data: JSON.stringify({ type: "stream_open", id: subId2, result: { kind: "terminal", raw: true } }) });
    for (const seq of [1, 2, 2, 1, 3]) {
      ws.onmessage?.({
        data: JSON.stringify({
          type: "stream_event",
          id: subId2,
          event: { kind: "terminal_data", seq, data: Buffer.from(`f${seq}`).toString("base64"), cols: 80, rows: 24, at: seq },
        }),
      });
    }
    assert.deepEqual(deliveredSeqs, [1, 2, 3], "duplicate/late frames dropped without blocking or falsely resyncing seq=3");
    assert.equal(
      sentFrames().filter((f) => f.type === "stream_subscribe").length,
      subsAfterMissingFirst,
      "stale/duplicate frames must not trigger unnecessary resubscribe",
    );

    // 3. Forward gap (3 -> 5) triggers full resync and does not deliver seq=5.
    ws.onmessage?.({
      data: JSON.stringify({
        type: "stream_event",
        id: subId2,
        event: { kind: "terminal_data", seq: 5, data: Buffer.from("gap-5").toString("base64"), cols: 80, rows: 24, at: 5 },
      }),
    });
    assert.deepEqual(deliveredSeqs, [1, 2, 3]);
    assert.ok(
      sentFrames().filter((f) => f.type === "stream_subscribe").length > subsAfterMissingFirst,
      "forward seq gap must trigger resubscribeSingleStream",
    );
  } finally {
    unsub?.();
    stopRelayLink();
    g.WebSocket = origWs;
    g.fetch = origFetch;
  }
});
