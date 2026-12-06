/**
 * Hermetic unit & integration tests for server-authoritative causal watermarks
 * returned by `hostd`'s `terminal.send` RPC (`hostTs`, `baselineEventId`, `baselinePos`, `sessionKey`)
 * and `UnifloAdapter`'s O(1) in-memory causal watermark tracker.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import test from "node:test";
import type { Agent, ConvEvent, TerminalSendResult } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

function makeTestAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-a/hc:t10",
    deviceId: "host-a",
    source: "hc",
    localId: "t10",
    harness: "antigravity",
    title: "Demo Agent",
    status: "idle",
    isShell: false,
    sessionKey: "antigravity:sess-causal-01",
    updatedAt: Date.now(),
    ...overrides,
  };
}

type HostRpcFn = (
  f: { type: "rpc"; id: string; from: string; method: string; params: unknown },
  reply: (frame: Record<string, unknown>) => void,
) => Promise<void>;

let rpcCallSeq = 0;

async function invokeRpc<T>(host: Host, method: string, params: unknown): Promise<T> {
  let replyFrame: Record<string, unknown> | null = null;
  const handleRpc = (host as unknown as { handleRpc: HostRpcFn }).handleRpc.bind(host);
  await handleRpc(
    { type: "rpc", id: `rpc-${++rpcCallSeq}`, from: "viewer-1", method, params },
    (frame) => {
      replyFrame = frame;
    },
  );
  assert.ok(replyFrame, `expected rpc reply for ${method}`);
  const f = replyFrame as { error?: { code: string; message: string }; result?: T };
  if (f.error) {
    throw new Error(`${f.error.code}: ${f.error.message}`);
  }
  return f.result as T;
}

test("UnifloAdapter tracks O(1) in-memory causal watermark from live SSE even with 0 active viewers and enforces monotonicity", () => {
  const uniflo = new UnifloAdapter("http://127.0.0.1:9");
  const sessionKey = "antigravity:sess-sse-1";
  const onLiveFrame = (uniflo as unknown as { onLiveFrame: (raw: string) => void }).onLiveFrame.bind(uniflo);

  assert.equal(uniflo.getSessionCausalWatermark(sessionKey), null);

  // Live SSE event arrives with zero listeners attached.
  onLiveFrame(
    `data: ${JSON.stringify({
      type: "event",
      event: {
        id: "s13471",
        session: sessionKey,
        kind: "assistant_message",
        text: "previous reply",
        ts: 1_760_000_000_000,
        pos: "28638500",
      },
    })}`,
  );
  assert.deepEqual(uniflo.getSessionCausalWatermark(sessionKey), {
    baselineEventId: "s13471",
    baselinePos: 28638500,
  });

  // Compound pos (`28639019:c0`) advances watermark cleanly.
  onLiveFrame(
    `data: ${JSON.stringify({
      type: "event",
      event: {
        id: "s13472:c0",
        session: sessionKey,
        kind: "tool_call",
        call_id: "c0",
        name: "read_file",
        input: {},
        ts: 1_760_000_001_000,
        pos: "28639019:c0",
      },
    })}`,
  );
  assert.deepEqual(uniflo.getSessionCausalWatermark(sessionKey), {
    baselineEventId: "s13472:c0",
    baselinePos: 28639019,
  });

  // Out-of-order / stale event with lower pos MUST NOT regress the watermark.
  onLiveFrame(
    `data: ${JSON.stringify({
      type: "event",
      event: {
        id: "s13460",
        session: sessionKey,
        kind: "assistant_message",
        text: "stale",
        ts: 1_759_999_990_000,
        pos: "28630000",
      },
    })}`,
  );
  assert.deepEqual(uniflo.getSessionCausalWatermark(sessionKey), {
    baselineEventId: "s13472:c0",
    baselinePos: 28639019,
  });

  // Clear watermark on session reset.
  uniflo.clearSessionWatermark(sessionKey);
  assert.equal(uniflo.getSessionCausalWatermark(sessionKey), null);
});

test("UnifloAdapter.events() seeds watermark from latest page without regressing concurrent live SSE events", async () => {
  const sessionKey = "claude:sess-page-1";
  let releasePageFetch: (() => void) | null = null;
  let pageCount = 0;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "";
    if (url.includes("/events?")) {
      pageCount += 1;
      const current = pageCount;
      const respond = () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            events: [
              { id: "e1", session: sessionKey, kind: "user_message", text: "first", ts: 1000, pos: "100" },
              { id: "e2", session: sessionKey, kind: "assistant_message", text: "reply", ts: 2000, pos: "250" },
            ],
            next_before: null,
          }),
        );
      };
      if (current === 2) {
        releasePageFetch = respond;
        return;
      }
      respond();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const uniflo = new UnifloAdapter(`http://127.0.0.1:${addr.port}`);
  const onLiveFrame = (uniflo as unknown as { onLiveFrame: (raw: string) => void }).onLiveFrame.bind(uniflo);

  try {
    // Page 1 seeds watermark cleanly.
    const p1 = await uniflo.events(sessionKey, 40);
    assert.equal(p1.events.length, 2);
    assert.deepEqual(uniflo.getSessionCausalWatermark(sessionKey), {
      baselineEventId: "e2",
      baselinePos: 250,
    });

    // Invalidate cache so Page 2 hits HTTP and stalls mid-flight.
    uniflo.invalidateSessionEventsCache(sessionKey);
    const p2Promise = uniflo.events(sessionKey, 40);
    await new Promise((r) => setTimeout(r, 20));

    // While Page 2 is in flight, a newer live SSE event arrives (pos: 500).
    onLiveFrame(
      `data: ${JSON.stringify({
        type: "event",
        event: {
          id: "e3-live",
          session: sessionKey,
          kind: "user_message",
          text: "newer prompt",
          ts: 3000,
          pos: "500",
        },
      })}`,
    );
    assert.deepEqual(uniflo.getSessionCausalWatermark(sessionKey), {
      baselineEventId: "e3-live",
      baselinePos: 500,
    });

    // Now release the stale Page 2 response (pos: 250) — epoch mismatch MUST preserve live pos: 500!
    assert.ok(releasePageFetch);
    (releasePageFetch as () => void)();
    await p2Promise;

    assert.deepEqual(uniflo.getSessionCausalWatermark(sessionKey), {
      baselineEventId: "e3-live",
      baselinePos: 500,
    });
  } finally {
    uniflo.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Host terminal.send captures hostTs, baselineEventId, baselinePos, sessionKey strictly BEFORE PTY injection with zero slow I/O", async () => {
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "tok", deviceId: "host-a", name: "Test Host" },
    autoStartUniflo: false,
    log: () => {},
  });

  const agent = makeTestAgent();
  host.agents = [agent];

  // Seed Uniflo in-memory watermark directly as if prior turn finished at s13471 / pos 28638900.
  host.uniflo.recordSessionWatermark(agent.sessionKey!, {
    id: "s13471",
    pos: "28638900",
    ts: Date.now() - 5_000,
  });

  // Track exact ordering: watermark capture MUST happen BEFORE hc.send runs,
  // and even if hc.send triggers an immediate Uniflo event write (s13472 / pos 28639019),
  // terminal.send MUST return the PRE-injection watermark (s13471 / 28638900).
  const sendCalls: Array<{ localId: string; text: string; at: number }> = [];
  host.hc.send = async (localId: string, text: string) => {
    sendCalls.push({ localId, text, at: Date.now() });
    // Simulate Uniflo writing the newly injected prompt at higher pos immediately on PTY write.
    host.uniflo.recordSessionWatermark(agent.sessionKey!, {
      id: `s${13471 + sendCalls.length}`,
      pos: String(28638900 + sendCalls.length * 119),
      ts: Date.now(),
    });
  };

  // Make sure `uniflo.events()` is NEVER called during `terminal.send` (zero slow HTTP I/O).
  let unifloHttpCalls = 0;
  host.uniflo.events = async () => {
    unifloHttpCalls += 1;
    return { events: [] as ConvEvent[], more: false, nextBefore: null };
  };

  const t0 = performance.now();
  const wallBefore = Date.now();
  const res1 = await invokeRpc<TerminalSendResult>(host, "terminal.send", {
    agent: agent.key,
    text: "Run full diagnostic checks",
    enter: true,
  });
  const elapsedMs = performance.now() - t0;
  const wallAfter = Date.now();

  assert.equal(unifloHttpCalls, 0, "terminal.send must NOT perform slow Uniflo HTTP I/O");
  assert.ok(elapsedMs < 50, `terminal.send watermark capture must be fast in-memory (got ${elapsedMs.toFixed(2)}ms)`);
  assert.equal(res1.ok, true);
  assert.equal(res1.sessionKey, agent.sessionKey);
  assert.equal(res1.baselineEventId, "s13471");
  assert.equal(res1.baselinePos, 28638900);
  assert.ok(typeof res1.hostTs === "number" && res1.hostTs >= wallBefore && res1.hostTs <= wallAfter);

  // Wait for queued drain to finish so s13472 / 28639019 is now recorded.
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sendCalls.length, 1);

  // Second send observes the advanced watermark (s13472 / 28639019) before injecting send #2.
  const res2 = await invokeRpc<TerminalSendResult>(host, "terminal.send", {
    agent: agent.key,
    text: "Follow-up prompt",
    enter: true,
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.sessionKey, agent.sessionKey);
  assert.equal(res2.baselineEventId, "s13472");
  assert.equal(res2.baselinePos, 28639019);
  assert.ok(typeof res2.hostTs === "number" && res2.hostTs >= res1.hostTs!);
});

test("Host terminal.send handles concurrent sends and agents without sessionKey gracefully", async () => {
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "tok", deviceId: "host-b", name: "Test Host B" },
    autoStartUniflo: false,
    log: () => {},
  });

  const agentBound = makeTestAgent({
    key: "host-b/hc:t1",
    deviceId: "host-b",
    localId: "t1",
    sessionKey: "codex:sess-concurrent",
  });
  const agentCold = makeTestAgent({
    key: "host-b/hc:t2",
    deviceId: "host-b",
    localId: "t2",
    sessionKey: undefined,
  });
  host.agents = [agentBound, agentCold];

  host.uniflo.recordSessionWatermark(agentBound.sessionKey!, {
    id: "ev-99",
    pos: "9900",
    ts: Date.now() - 1_000,
  });

  let releaseFirstSend: (() => void) | null = null;
  let callIndex = 0;
  host.hc.send = async () => {
    callIndex += 1;
    if (callIndex === 1) {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve;
      });
    }
  };

  // Fire 5 concurrent terminal.send RPCs against the same agent.
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      invokeRpc<TerminalSendResult>(host, "terminal.send", {
        agent: agentBound.key,
        text: `concurrent msg ${idx + 1}`,
        enter: true,
      }),
    ),
  );

  for (let i = 0; i < results.length; i += 1) {
    const r = results[i]!;
    assert.equal(r.ok, true);
    assert.equal(r.sessionKey, agentBound.sessionKey);
    assert.equal(r.baselineEventId, "ev-99");
    assert.equal(r.baselinePos, 9900);
    assert.ok(typeof r.hostTs === "number" && Number.isFinite(r.hostTs));
    assert.equal(r.position, i);
  }

  // Release blocked drain so no dangling promises remain.
  if (releaseFirstSend) (releaseFirstSend as () => void)();
  await new Promise((r) => setTimeout(r, 15));

  // Agent without bound sessionKey still returns authoritative hostTs without throwing.
  const coldRes = await invokeRpc<TerminalSendResult>(host, "terminal.send", {
    agent: agentCold.key,
    text: "cold start message",
    enter: true,
  });
  assert.equal(coldRes.ok, true);
  assert.ok(typeof coldRes.hostTs === "number" && Number.isFinite(coldRes.hostTs));
  assert.equal(coldRes.sessionKey, undefined);
  assert.equal(coldRes.baselineEventId, undefined);
  assert.equal(coldRes.baselinePos, undefined);
});
