/**
 * Regression suite for B32 sync/disconnect forensic log sweep:
 * 1. `RelayHeartbeatGuard` & `isPeriodicTimerOverrun`: prevents self-inflicted `hostd` relay
 *    disconnects after local event-loop stalls/OS sleep while terminating genuine dead relays.
 * 2. `UnifloEventsFlightCoordinator` + `UnifloAdapter.events()`: prevents slow/failing
 *    `"background"` stale-refreshes from poisoning foreground `"interactive"` reads or cooldowns.
 * 3. `resolveEffectiveUnifloTimeoutMs`: loopback single-session metadata & background events floors.
 * 4. `computeChildrenRevision`, `isSubagentLifecycleToolName`, `collectLiveDescendantsFromIndex`,
 *    and `UnifloAdapter.children()` / `sessionUsage()`: stops Swarm parent token churn from
 *    thrashing `session.children`, keeps worker identity enrichment off `interactiveSem`, and
 *    avoids redundant HTTP BFS in `sessionUsage()` when live index is complete.
 * 5. `HcAdapter` fast shell-to-agent resync when a plain shell terminal's title changes.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test, type TestContext } from "node:test";
import {
  HEARTBEAT_MAX_OVERRUN_GRACES,
  RelayHeartbeatGuard,
  isPeriodicTimerOverrun,
} from "../src/relayHeartbeatGuard.ts";
import {
  collectLiveDescendantsFromIndex,
  computeChildrenRevision,
  isSubagentLifecycleToolName,
  UnifloEventsFlightCoordinator,
} from "../src/unifloSyncHelpers.ts";
import {
  UNIFLO_LOOPBACK_INTERACTIVE_CHILDREN_TIMEOUT_MS,
  UNIFLO_LOOPBACK_INTERACTIVE_EVENTS_TIMEOUT_MS,
  resolveEffectiveUnifloTimeoutMs,
} from "../src/unifloTransport.ts";
import { UnifloAdapter } from "../src/uniflo.ts";
import { HcAdapter } from "../src/hc.ts";

async function startServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
  const srv = createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });
  const addr = srv.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

describe("B32 Sync & Disconnect Forensic Fixes", () => {
  test("RelayHeartbeatGuard grants bounded grace on event-loop/sleep timer overrun and still terminates genuinely silent relays", () => {
    let now = 1_000_000;
    const guard = new RelayHeartbeatGuard(30_000, { now: () => now });
    guard.onOpen(now);

    // Tick 1 at normal 30s cadence -> ping (missedPongs = 1).
    now += 30_000;
    const t1 = guard.onTick();
    assert.equal(t1.action, "ping");
    assert.equal(t1.overrun, false);
    assert.equal(t1.missedPongs, 1);

    // Tick 2 fires 31s overdue after a 31s local event-loop block (elapsed = 61s) -> must NOT terminate!
    now += 61_000;
    const t2 = guard.onTick();
    assert.equal(t2.action, "ping");
    assert.equal(t2.overrun, true);
    assert.equal(t2.missedPongs, 1);
    assert.equal(t2.overrunGracesUsed, 1);

    // Pending TCP pong arrives right after timers yield to poll -> full reset.
    now += 5;
    guard.onInbound(now);

    // Now simulate a genuinely dead relay (no pongs at normal 30s cadence):
    // Tick 1 -> missedPongs 1; Tick 2 -> missedPongs 2; Tick 3 -> terminate.
    now += 30_000;
    assert.equal(guard.onTick().action, "ping");
    now += 30_000;
    assert.equal(guard.onTick().action, "ping");
    now += 30_000;
    const drop = guard.onTick();
    assert.equal(drop.action, "terminate");
    assert.equal(drop.missedPongs, 2);

    // Bounded overrun cap: repeated overruns on a dead socket still terminate once grace budget is exhausted.
    guard.onOpen(now);
    now += 30_000;
    assert.equal(guard.onTick().action, "ping");
    now += 30_000;
    assert.equal(guard.onTick().action, "ping"); // missedPongs = 2
    for (let i = 0; i < HEARTBEAT_MAX_OVERRUN_GRACES; i += 1) {
      now += 60_000;
      const g = guard.onTick();
      assert.equal(g.action, "ping");
      assert.equal(g.overrun, true);
    }
    now += 60_000;
    assert.equal(guard.onTick().action, "terminate");
  });

  test("isPeriodicTimerOverrun ignores normal small timer jitter and catches multi-second stalls", () => {
    assert.equal(isPeriodicTimerOverrun(120, 100), false, "20ms jitter on 100ms test timer must not trigger overrun");
    assert.equal(isPeriodicTimerOverrun(21_000, 20_000), false, "1s jitter on 20s hc timer must not trigger overrun");
    assert.equal(isPeriodicTimerOverrun(31_500, 20_000), true, "11.5s overdue on 20s hc timer must trigger overrun");
    assert.equal(isPeriodicTimerOverrun(36_000, 30_000), true, "6s overdue on 30s relay heartbeat must trigger overrun");
  });

  test("UnifloEventsFlightCoordinator prevents interactive callers from joining background flights while allowing background to join interactive", () => {
    const coord = new UnifloEventsFlightCoordinator<string>();
    const bg = { limit: 80, dispatched: true, servedStale: false, promise: Promise.resolve("bg") };
    coord.set("s1", "background", bg);

    assert.equal(coord.getJoinable("s1", "interactive"), undefined, "interactive MUST NOT join background flight");
    assert.equal(coord.getJoinable("s1", "background"), bg, "background coalesces onto background flight");

    const fg = { limit: 80, dispatched: true, servedStale: false, promise: Promise.resolve("fg") };
    coord.set("s1", "interactive", fg);
    assert.equal(coord.getJoinable("s1", "interactive"), fg);
    assert.equal(coord.getJoinable("s1", "background"), fg, "background may coalesce onto active interactive flight");

    coord.deleteIf("s1", "background", bg);
    assert.equal(coord.getActive("s1", "interactive"), fg, "deleting background flight must not disturb interactive slot");
  });

  test("UnifloAdapter.events() isolates interactive reads from a failing background stale-refresh and never trips foreground cooldown", async (t) => {
    const bgGate: { release: (() => void) | null } = { release: null };
    let isoCalls = 0;
    let cooldownCalls = 0;
    const base = await startServer(t, (req, res) => {
      if (req.url?.includes("codex%3Aiso-1/events")) {
        isoCalls += 1;
        if (isoCalls === 1) {
          // Slow failing background refresh held open until interactive arrives and finishes.
          bgGate.release = () => {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "busy" }));
          };
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            events: [{ id: "ev-fresh", pos: "1", ts: 1000, kind: "assistant_message", text: "ok", session: "codex:iso-1" }],
            next_before: null,
          }),
        );
        return;
      }
      if (req.url?.includes("codex%3Abg-fail/events")) {
        cooldownCalls += 1;
        if (cooldownCalls <= 3) {
          res.writeHead(503, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "busy" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            events: [{ id: "ev-live", pos: "1", ts: 2000, kind: "assistant_message", text: "live", session: "codex:bg-fail" }],
            next_before: null,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    const u = new UnifloAdapter(base);
    t.after(() => u.stop());
    u.eventsFailureCooldownBaseMs = 60_000;

    // 1. Start a hung background refresh first; foreground interactive read must NOT join it and must complete immediately.
    const bgPromise = u.events("codex:iso-1", 80, undefined, { bypassCache: true, priority: "background" });
    await new Promise((r) => setTimeout(r, 30));
    const fgResult = await u.events("codex:iso-1", 80, undefined, { bypassCache: true, priority: "interactive" });
    assert.equal(fgResult.events.length, 1);
    assert.equal(fgResult.events[0]?.id, "ev-fresh");
    bgGate.release?.();
    await bgPromise.catch(() => undefined);

    // 2. Three consecutive background failures on an uncached session MUST NOT trip interactive cooldown!
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(() => u.events("codex:bg-fail", 80, undefined, { bypassCache: true, priority: "background" }));
    }
    const fgAfterBgFails = await u.events("codex:bg-fail", 80, undefined, { bypassCache: true, priority: "interactive" });
    assert.equal(fgAfterBgFails.events[0]?.id, "ev-live");
  });

  test("resolveEffectiveUnifloTimeoutMs extends loopback session metadata & background events while honoring explicit clientTimeoutMs", () => {
    const local = "http://127.0.0.1:7311";
    assert.equal(
      resolveEffectiveUnifloTimeoutMs(local, "/v1/sessions/antigravity%3Aabc/events?limit=80", "interactive", 5_000),
      UNIFLO_LOOPBACK_INTERACTIVE_EVENTS_TIMEOUT_MS,
    );
    assert.equal(
      resolveEffectiveUnifloTimeoutMs(local, "/v1/sessions/antigravity%3Aabc/events?limit=80", "background", 5_000),
      UNIFLO_LOOPBACK_INTERACTIVE_CHILDREN_TIMEOUT_MS,
    );
    assert.equal(
      resolveEffectiveUnifloTimeoutMs(local, "/v1/sessions/antigravity%3Aabc", "interactive", 5_000),
      UNIFLO_LOOPBACK_INTERACTIVE_CHILDREN_TIMEOUT_MS,
    );
    assert.equal(
      resolveEffectiveUnifloTimeoutMs(local, "/v1/sessions/antigravity%3Aabc/events?limit=80", "interactive", 5_000, 3_500),
      3_500,
    );
    assert.equal(
      resolveEffectiveUnifloTimeoutMs("https://remote.example.com", "/v1/sessions/antigravity%3Aabc", "interactive", 5_000),
      5_000,
    );
  });

  test("computeChildrenRevision & isSubagentLifecycleToolName decouple session.children cache from parent chat churn", () => {
    assert.equal(isSubagentLifecycleToolName("invoke_subagent"), true);
    assert.equal(isSubagentLifecycleToolName("swarm"), true);
    assert.equal(isSubagentLifecycleToolName("manage_subagents"), true);
    assert.equal(isSubagentLifecycleToolName("read_file"), false);
    assert.equal(isSubagentLifecycleToolName("run_command"), false);
    assert.equal(isSubagentLifecycleToolName("edit_file"), false);

    const childByParent = new Map<string, Map<string, "idle" | "work">>([
      ["antigravity:parent", new Map([["antigravity:w1", "work"]])],
    ]);
    const subSessionsByKey = new Map([
      ["antigravity:w1", { status: "work", updated_at: 100, role: "builder" }],
    ]);

    const rev1 = computeChildrenRevision("antigravity:parent", {
      live: true,
      subSessionsLoaded: true,
      subSessionsTruncated: false,
      lastSubRefreshAt: 1000,
      childByParent,
      subSessionsByKey,
      childrenToolEpoch: 0,
      fallbackRevision: 10,
    });
    const rev2 = computeChildrenRevision("antigravity:parent", {
      live: true,
      subSessionsLoaded: true,
      subSessionsTruncated: false,
      lastSubRefreshAt: 1000,
      childByParent,
      subSessionsByKey,
      childrenToolEpoch: 0,
      fallbackRevision: 999, // Parent emitted 989 chat tokens, zero child changed!
    });
    assert.equal(rev1, rev2, "parent chat token churn must not bust live childrenRevision");

    // Child transitions to idle -> revision MUST change immediately.
    childByParent.get("antigravity:parent")!.set("antigravity:w1", "idle");
    const rev3 = computeChildrenRevision("antigravity:parent", {
      live: true,
      subSessionsLoaded: true,
      subSessionsTruncated: false,
      lastSubRefreshAt: 1000,
      childByParent,
      subSessionsByKey,
      childrenToolEpoch: 0,
      fallbackRevision: 999,
    });
    assert.notEqual(rev2, rev3, "child status change must immediately advance childrenRevision");
  });

  test("collectLiveDescendantsFromIndex & UnifloAdapter.sessionUsage() avoid parent-query HTTP fanout when live index is complete", async (t) => {
    const parentQueries: string[] = [];
    const base = await startServer(t, (req, res) => {
      const url = req.url ?? "";
      if (url.includes("q=parent")) {
        parentQueries.push(url);
        res.writeHead(200, { "Content-Type": "application/json" }).end("[]");
        return;
      }
      if (url.includes("/usage")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ totals: { steps: 2, input: 100, output: 50, cost_usd: 0.05 }, turns: [], steps: [] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ rows: [] }));
    });

    const childByParent = new Map<string, Map<string, "idle" | "work">>([
      ["antigravity:root", new Map([["antigravity:c1", "idle"]])],
      ["antigravity:c1", new Map([["antigravity:gc1", "work"]])],
    ]);
    const subSessionsByKey = new Map([
      ["antigravity:c1", { key: "antigravity:c1", parent: "antigravity:root", harness: "antigravity", status: "idle", updated_at: Date.now(), started_at: Date.now(), usage: { steps: 3, cost_usd: 0.1, input: 200, output: 100 } }],
      ["antigravity:gc1", { key: "antigravity:gc1", parent: "antigravity:c1", harness: "antigravity", status: "work", updated_at: Date.now(), started_at: Date.now(), usage: { steps: 4, cost_usd: 0.2, input: 300, output: 150 } }],
    ]);

    const flat = collectLiveDescendantsFromIndex("antigravity:root", childByParent, subSessionsByKey);
    assert.deepEqual(flat.map((s) => s.key), ["antigravity:c1", "antigravity:gc1"]);

    const u = new UnifloAdapter(base);
    t.after(() => u.stop());
    u.live = true;
    Object.assign(u as unknown as Record<string, unknown>, {
      subSessionsLoaded: true,
      subSessionsTruncated: false,
      lastSubRefreshAt: Date.now(),
      childByParent,
      subSessionsByKey,
    });
    const usage = await u.sessionUsage("antigravity:root", { skipModels: true });
    assert.equal(parentQueries.length, 0, "live complete index must not fire /v1/sessions?q=parent HTTP fanout");
    assert.equal(usage.subagentCount, 2);
    assert.equal(usage.subagentSteps, 7);
  });

  test("HcAdapter triggers immediate resync when a plain shell terminal's title changes (CLI launched inside zsh)", () => {
    const hc = new HcAdapter();
    let resyncCount = 0;
    Object.assign(hc as unknown as Record<string, unknown>, {
      resync: () => { resyncCount += 1; },
      titleFlush: () => {},
    });
    hc.terminals.set("t-shell", {
      address: "t-shell",
      title: "zsh",
      foreground: { argv: ["/bin/zsh", "-il"], name: "zsh", pid: 100 },
      status: null,
    });
    hc.terminals.set("t-agent", {
      address: "t-agent",
      title: "Old title",
      foreground: { argv: ["/opt/homebrew/bin/agy"], name: "agy", pid: 200 },
      status: { app: "antigravity", state: "working" },
    });

    const onLine = (hc as unknown as { onLine(line: string): void }).onLine.bind(hc);
    // Title change on already-recognized agent must NOT spam resync.
    onLine(JSON.stringify({ method: "event", params: { type: "title", terminal: "t-agent", data: { title: "New title" } } }));
    assert.equal(resyncCount, 0);

    // Title change on plain shell terminal MUST trigger resync to detect newly launched CLI harness.
    onLine(JSON.stringify({ method: "event", params: { type: "title", terminal: "t-shell", data: { title: "Antigravity Session" } } }));
    assert.equal(resyncCount, 1);
  });
});
