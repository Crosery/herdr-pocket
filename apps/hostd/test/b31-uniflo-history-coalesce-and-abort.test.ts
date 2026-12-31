/**
 * Permanent deterministic regression suite for v0.3.46-beta.31 P0 local history performance:
 *  1. `(sessionKey, before)` history coalescing: `300 -> 120 -> 60` concurrent fallback retries
 *     and post-completion narrower reads hit 1 single upstream HTTP fetch via tail-slicing.
 *  2. `clientTimeoutMs` hard deadline immediately aborts upstream socket & frees `interactiveSem`
 *     (never waiting for the 15s default loopback floor or trapping slots).
 *  3. `minVisibleTurns` single-RPC aggregation collects >= target visible turns across tool-heavy
 *     pages in 1 round-trip while enforcing strict 3-page / 400-raw-event safety caps.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, test, type TestContext } from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { sessionOwner } from "../src/sessionReadPolicy.ts";
import { SessionRpcReader } from "../src/sessionRpc.ts";
import { UnifloAdapter } from "../src/uniflo.ts";
import {
  SESSION_EVENTS_MAX_VISIBLE_TURN_PAGES,
  SESSION_EVENTS_MAX_VISIBLE_TURN_RAW_EVENTS,
  countVisibleTurnEvents,
} from "../src/unifloHistoryCoalesce.ts";
import { resolveEffectiveUnifloTimeoutMs } from "../src/unifloTransport.ts";

function makeRawEvents(prefix: string, count: number, startIdx = 1) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${startIdx + i}`,
    pos: String(startIdx + i),
    kind: "assistant_message",
    ts: 1_700_000_000_000 + startIdx + i,
    text: `msg ${startIdx + i}`,
  }));
}

describe("B31-Perf: History (sessionKey, before) coalescing, clientTimeoutMs abort & minVisibleTurns", () => {
  test("300 -> 120 -> 60 concurrent retries & subsequent 80-event read share ONE single upstream HTTP request", async (t: TestContext) => {
    let upstreamHits = 0;
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((r) => { releaseFirst = r; });

    const srv = createServer(async (req, res) => {
      upstreamHits += 1;
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.endsWith("/events")) {
        await holdFirst;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ events: makeRawEvents("ev", 200, 1), next_before: "cur-0" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const uniflo = new UnifloAdapter(`http://127.0.0.1:${port}`, "");
    t.after(async () => {
      uniflo.stop();
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
    });

    const p300 = uniflo.events("codex:s1", 300, "cur-1");
    await new Promise((r) => setTimeout(r, 20));
    const p120 = uniflo.events("codex:s1", 120, "cur-1");
    const p60 = uniflo.events("codex:s1", 60, "cur-1");
    releaseFirst();

    const [r300, r120, r60] = await Promise.all([p300, p120, p60]);
    assert.equal(upstreamHits, 1, "300 -> 120 -> 60 concurrent fallback retries MUST coalesce into 1 upstream request");
    assert.equal(r300.events.length, 200);
    assert.equal(r120.events.length, 120);
    assert.equal(r60.events.length, 60);
    assert.equal(r60.events[0]?.id, "ev-141");
    assert.equal(r60.events.at(-1)?.id, "ev-200");
    assert.equal(r60.more, true);

    // Subsequent narrower read after completion hits `(sessionKey, before)` LRU cache with 0 upstream calls.
    const r80 = await uniflo.events("codex:s1", 80, "cur-1");
    assert.equal(upstreamHits, 1, "cached (sessionKey, before) page must serve narrower reads with 0 upstream calls");
    assert.equal(r80.events.length, 80);
    assert.equal(r80.events[0]?.id, "ev-121");
  });

  test("clientTimeoutMs bounds loopback events deadline, aborts hung socket immediately, and frees interactiveSem", async (t: TestContext) => {
    assert.equal(
      resolveEffectiveUnifloTimeoutMs("http://127.0.0.1:7311", "/v1/sessions/a/events?limit=80", "interactive", 5_000, 600),
      600,
    );
    assert.equal(
      resolveEffectiveUnifloTimeoutMs("http://127.0.0.1:7311", "/v1/sessions/a/events?limit=80", "interactive", 5_000, undefined),
      15_000,
    );

    let hungClosed = false;
    const srv = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.searchParams.get("before") === "hang") {
        req.on("close", () => { hungClosed = true; });
        return; // deliberately hang forever until client aborts
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ events: makeRawEvents("fast", 5, 1), next_before: null }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const uniflo = new UnifloAdapter(`http://127.0.0.1:${port}`, "");
    t.after(async () => {
      uniflo.stop();
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
    });

    const t0 = Date.now();
    await assert.rejects(
      uniflo.events("codex:hang", 80, "hang", { clientTimeoutMs: 500 }),
      /timed out/i,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3_000, `expected clientTimeoutMs abort near 500ms, got ${elapsed}ms`);

    const sem = (uniflo as unknown as { interactiveSem: { inFlight: number } }).interactiveSem;
    assert.equal(sem.inFlight, 0, "aborted request must immediately release interactiveSem slot");

    // Verify follow-up fast read works immediately after abort.
    const fast = await uniflo.events("codex:fast", 80, "ok-cur", { clientTimeoutMs: 2_000 });
    assert.equal(fast.events.length, 5);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(hungClosed, true, "server socket must observe client abort close");
  });

  test("SessionRpcReader minVisibleTurns aggregates tool-heavy pages in 1 RPC and respects 3-page / 400-raw caps", async () => {
    const ag = {
      key: "host-1/hc:a1",
      deviceId: "host-1",
      source: "hc",
      localId: "a1",
      harness: "antigravity",
      status: "working",
      cwd: "/workspace/demo",
      programPid: 42,
      sessionKey: "antigravity:noisy",
      updatedAt: 1_700_000_000_000,
      isShell: false,
    } as Agent;

    const makeNoisyPage = (tag: string, noiseCount: number, visibleCount: number, nextBefore: string | null) => {
      const events: ConvEvent[] = [];
      for (let i = 0; i < noiseCount; i += 1) {
        events.push({ id: `${tag}-tool-${i}`, kind: "tool_call", ts: 1, name: "read", input: "{}" } as ConvEvent);
      }
      for (let i = 0; i < visibleCount; i += 1) {
        events.push({
          id: `${tag}-vis-${i}`,
          kind: i % 2 === 0 ? "user_message" : "assistant_message",
          ts: 2,
          text: `${tag} msg ${i}`,
        } as ConvEvent);
      }
      return { events, more: nextBefore !== null, nextBefore };
    };

    const pages: Record<string, ReturnType<typeof makeNoisyPage>> = {
      head: makeNoisyPage("p1", 50, 1, "c2"),
      c2: makeNoisyPage("p2", 40, 3, "c3"),
      c3: makeNoisyPage("p3", 20, 3, "c4"),
      c4: makeNoisyPage("p4", 20, 4, null),
    };
    const seenCursors: Array<string | undefined> = [];
    const seenTimeouts: Array<number | undefined> = [];

    const reader = new SessionRpcReader({
      target: async () => ({ agent: ag, owner: sessionOwner(ag), key: ag.sessionKey! }),
      current: () => ag,
      revision: () => 1,
      read: async (_key, _limit, before, opts) => {
        seenCursors.push(before);
        seenTimeouts.push(opts?.clientTimeoutMs);
        return pages[before ?? "head"]!;
      },
      observe: () => {},
      project: (e) => [e],
      missing: () => {},
    });

    const page = await reader.events({
      agent: ag.key,
      limit: 100,
      minVisibleTurns: 6,
      clientTimeoutMs: 4_000,
    });
    assert.deepEqual(seenCursors, [undefined, "c2", "c3"]);
    assert.deepEqual(seenTimeouts, [4_000, 4_000, 4_000]);
    assert.equal(countVisibleTurnEvents(page.events), 7, "1 + 3 + 3 visible turns gathered in one RPC");
    assert.equal(page.more, true);
    assert.equal(page.nextBefore, "c4");

    // Endless zero-visible-turn noise still obeys hard 3-page & 400-raw bounds (never infinite loop).
    let endlessCalls = 0;
    const boundedReader = new SessionRpcReader({
      target: async () => ({ agent: ag, owner: sessionOwner(ag), key: ag.sessionKey! }),
      current: () => ag,
      revision: () => 1,
      read: async (_key, limit, before) => {
        endlessCalls += 1;
        return makeNoisyPage(`e${endlessCalls}`, Math.min(limit, 200), 0, `next-${before ?? 0}-${endlessCalls}`);
      },
      observe: () => {},
      project: (e) => [e],
      missing: () => {},
    });
    const bounded = await boundedReader.events({ agent: ag.key, limit: 200, minVisibleTurns: 20 });
    assert.ok(endlessCalls <= SESSION_EVENTS_MAX_VISIBLE_TURN_PAGES);
    assert.ok(bounded.events.length <= SESSION_EVENTS_MAX_VISIBLE_TURN_RAW_EVENTS);
  });
});
