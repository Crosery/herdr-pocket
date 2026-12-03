import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { shouldBypassWsCompression, nextSweepVerdict, RELAY_MAX_MISSED_PONGS } from "../src/server.ts";

describe("B-NET-01 & B-NET-02: Relay weak-network heartbeat tolerance & portal compression bypass", () => {
  test("shouldBypassWsCompression skips zlib on already-compressed portal image frames but keeps JSON/text compressed", () => {
    const jpegPortalFrame = JSON.stringify({
      type: "stream_event",
      id: "s1",
      event: { kind: "portal_frame", portalId: "p1", mime: "image/jpeg", data: "A".repeat(4096) },
    });
    const webpPortalFrame = JSON.stringify({
      type: "stream_event",
      id: "s1",
      event: { kind: "portal_frame", portalId: "p1", mime: "image/webp", data: "B".repeat(4096) },
    });
    const terminalFrame = JSON.stringify({
      type: "stream_event",
      id: "s2",
      event: { kind: "terminal_data", data: "hello world ".repeat(200) },
    });
    const rpcResult = JSON.stringify({
      type: "rpc_result",
      id: "r1",
      result: { events: Array.from({ length: 50 }, (_, i) => ({ id: String(i), text: "hello" })) },
    });

    assert.equal(shouldBypassWsCompression("stream_event", jpegPortalFrame), true);
    assert.equal(shouldBypassWsCompression("stream_event", webpPortalFrame), true);
    assert.equal(shouldBypassWsCompression("stream_event", terminalFrame), false);
    assert.equal(shouldBypassWsCompression("rpc_result", rpcResult), false);
    assert.equal(shouldBypassWsCompression("agents", '{"type":"agents"}'), false);
  });

  test("nextSweepVerdict tolerates 1 transient missed pong and terminates on 2nd consecutive miss", () => {
    assert.ok(RELAY_MAX_MISSED_PONGS >= 2, "must tolerate at least 1 missed pong on weak cellular links");

    // 0 missed -> send ping, missed becomes 1
    const first = nextSweepVerdict(0);
    assert.equal(first.action, "ping");
    assert.equal(first.nextMissed, 1);

    // 1 missed -> still send another ping instead of single-strike killing a cellular link
    const second = nextSweepVerdict(first.nextMissed);
    assert.equal(second.action, "ping");
    assert.equal(second.nextMissed, 2);

    // >= RELAY_MAX_MISSED_PONGS -> terminate dead socket cleanly
    const dead = nextSweepVerdict(RELAY_MAX_MISSED_PONGS);
    assert.equal(dead.action, "terminate");
  });
});
