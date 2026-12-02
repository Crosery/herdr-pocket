/**
 * Hostd TDD regression suite for Uniflo multi-level subagent descendant rollup,
 * live SSE child activity propagation, and shortened active subagent refresh cadence
 * (`B-SUB-01`).
 *
 * Run standalone from repository root or `apps/hostd`:
 *   node --test apps/hostd/test/uniflo-subagent-rollup.test.ts
 */
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import type { UnifloSession } from "../src/uniflo.ts";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}

interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpHostdSubagentRollupProtocolHook";

async function ensureProtocolHook(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protocolEntryUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        try {
          return nextResolve(specifier, context);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
            return nextResolve(protocolEntryUrl, context);
          }
          throw err;
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

await ensureProtocolHook();
const { UnifloAdapter } = await import("../src/uniflo.ts");

const ROOT_KEY = "claude:root-rollup-0001";
const BARRIER_KEY = "claude:barrier-sync-0001";

function makeRootAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-a/hc:t1",
    deviceId: "host-a",
    source: "hc",
    localId: "t1",
    harness: "claude-code",
    cwd: "/tmp/subagent-rollup-demo",
    status: "done",
    isShell: false,
    updatedAt: 1000,
    ...overrides,
  };
}

interface MockUnifloHandle {
  base: string;
  push: (type: string, body: Record<string, unknown>) => void;
  setRoots: (next: UnifloSession[]) => void;
  setSubs: (next: UnifloSession[]) => void;
  rootQueries: () => number;
  subQueries: () => number;
  connected: () => number;
  close: () => Promise<void>;
}

async function createMockUniflo(initial: {
  roots: UnifloSession[];
  subs: UnifloSession[];
}): Promise<MockUnifloHandle> {
  const streams: ServerResponse[] = [];
  let roots = [...initial.roots];
  let subs = [...initial.subs];
  let rootQueries = 0;
  let subQueries = 0;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/v1/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      streams.push(res);
      return;
    }
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/v1/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/v1/sessions") {
      const q = url.searchParams.get("q") ?? "";
      if (q === "is:root") {
        rootQueries += 1;
        res.end(JSON.stringify(roots));
        return;
      }
      if (q === "is:sub") {
        subQueries += 1;
        res.end(JSON.stringify(subs));
        return;
      }
      res.end(JSON.stringify([...roots, ...subs]));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;

  let seq = 0;
  const push = (type: string, body: Record<string, unknown>) => {
    seq += 1;
    const frame = `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ type, seq, ...body })}\n\n`;
    for (const s of streams) {
      if (!s.destroyed) s.write(frame);
    }
  };

  return {
    base: `http://127.0.0.1:${addr.port}`,
    push,
    setRoots: (next) => {
      roots = [...next];
    },
    setSubs: (next) => {
      subs = [...next];
    },
    rootQueries: () => rootQueries,
    subQueries: () => subQueries,
    connected: () => streams.filter((s) => !s.destroyed).length,
    close: async () => {
      for (const s of streams) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitUntil(what: string, ok: () => boolean, ms = 3000): Promise<void> {
  const realNow = Date.now;
  const deadline = realNow() + ms;
  while (!ok()) {
    if (realNow() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("B-SUB-01a: UnifloAdapter rolls up multi-level descendants (child + grandchild + great-grandchild, out-of-order, cycle-safe) into root childCounts and enrich()", async (t) => {
  const root: UnifloSession = {
    key: ROOT_KEY,
    harness: "claude",
    cwd: "/tmp/subagent-rollup-demo",
    pid: 9101,
    updated_at: 1000,
    status: "idle",
  };
  const barrier: UnifloSession = {
    key: BARRIER_KEY,
    harness: "claude",
    cwd: "/tmp/subagent-barrier",
    pid: 9199,
    updated_at: 900,
    status: "idle",
  };
  const child1: UnifloSession = {
    key: "claude:child-1",
    harness: "claude",
    parent: ROOT_KEY,
    updated_at: 1100,
    status: "idle",
  };
  const grandchild1: UnifloSession = {
    key: "claude:grandchild-1",
    harness: "claude",
    parent: "claude:child-1",
    updated_at: 1200,
    status: "work",
  };

  const mock = await createMockUniflo({ roots: [root, barrier], subs: [child1, grandchild1] });
  const adapter = new UnifloAdapter(mock.base);
  t.after(async () => {
    adapter.stop();
    await mock.close();
  });

  let barrierHits = 0;
  adapter.onEvents(BARRIER_KEY, (ev) => {
    if (ev !== null) barrierHits += 1;
  });
  adapter.start(() => {});
  await waitUntil(
    "initial root + sub refresh and SSE stream",
    () => mock.rootQueries() >= 1 && mock.subQueries() >= 1 && mock.connected() === 1 && adapter.sessions.some((s) => s.key === ROOT_KEY),
  );
  mock.push("hello", { version: 1 });
  await waitUntil("live stream ready", () => adapter.live);

  const flushBarrier = async (tag: string) => {
    const before = barrierHits;
    mock.push("event", {
      event: { id: `barrier-${tag}`, session: BARRIER_KEY, ts: 2000, kind: "assistant_message", text: "sync" },
    });
    await waitUntil(`SSE barrier ${tag}`, () => barrierHits > before);
  };

  const agent = makeRootAgent();
  const pids = new Map<string, number | undefined>([[agent.key, 9101]]);

  // 1. Direct child C1 (idle) + grandchild G1 (work) must roll up to root R: subagents >= 2, subagentsWorking >= 1.
  assert.equal(adapter.rootSessionKey("claude:grandchild-1"), ROOT_KEY);
  const [enriched1] = adapter.enrich([agent], pids);
  assert.ok(enriched1, "enriched root agent must be returned");
  assert.equal(enriched1.sessionKey, ROOT_KEY);
  assert.ok(
    (enriched1.subagents ?? 0) >= 2,
    `B-SUB-01: root agent matched to ${ROOT_KEY} must roll up grandchild total (expected subagents >= 2, got ${enriched1.subagents})`,
  );
  assert.ok(
    (enriched1.subagentsWorking ?? 0) >= 1,
    `B-SUB-01: root agent matched to ${ROOT_KEY} must roll up working grandchild (expected subagentsWorking >= 1, got ${enriched1.subagentsWorking})`,
  );

  // 2. Out-of-order descendant arrival (G2 before C2) + 3rd-level great-grandchild GG1 + cycle guard.
  mock.push("session", {
    session: { key: "claude:grandchild-2", harness: "claude", parent: "claude:child-2", updated_at: 1300, status: "work" },
  });
  mock.push("session", {
    session: { key: "claude:child-2", harness: "claude", parent: ROOT_KEY, updated_at: 1310, status: "idle" },
  });
  mock.push("session", {
    session: { key: "claude:greatgrand-1", harness: "claude", parent: "claude:grandchild-1", updated_at: 1320, status: "work" },
  });
  // Cyclic orphan pair must never cause infinite recursion or corrupt root counts.
  mock.push("session", {
    session: { key: "claude:cyc-a", harness: "claude", parent: "claude:cyc-b", updated_at: 1330, status: "work" },
  });
  mock.push("session", {
    session: { key: "claude:cyc-b", harness: "claude", parent: "claude:cyc-a", updated_at: 1340, status: "idle" },
  });
  await flushBarrier("multi-level");

  assert.equal(adapter.rootSessionKey("claude:greatgrand-1"), ROOT_KEY);
  assert.equal(adapter.rootSessionKey("claude:grandchild-2"), ROOT_KEY);
  const [enriched2] = adapter.enrich([agent], pids);
  assert.ok(enriched2);
  assert.equal(enriched2.subagents, 5, "root must roll up C1 + G1 + GG1 + C2 + G2");
  assert.equal(enriched2.subagentsWorking, 3, "root must roll up working descendants G1 + GG1 + G2");
});

test("B-SUB-01b: UnifloAdapter transitions root subagentsWorking cleanly across grandchild and sibling work -> idle -> work updates", async (t) => {
  const root: UnifloSession = {
    key: ROOT_KEY,
    harness: "claude",
    cwd: "/tmp/subagent-rollup-demo",
    pid: 9102,
    updated_at: 1000,
    status: "idle",
  };
  const barrier: UnifloSession = {
    key: BARRIER_KEY,
    harness: "claude",
    cwd: "/tmp/subagent-barrier",
    pid: 9198,
    updated_at: 900,
    status: "idle",
  };
  const initialSubs: UnifloSession[] = [
    { key: "claude:c1", harness: "claude", parent: ROOT_KEY, updated_at: 1100, status: "idle" },
    { key: "claude:g1", harness: "claude", parent: "claude:c1", updated_at: 1200, status: "work" },
    { key: "claude:c2", harness: "claude", parent: ROOT_KEY, updated_at: 1250, status: "work" },
  ];

  const mock = await createMockUniflo({ roots: [root, barrier], subs: initialSubs });
  const adapter = new UnifloAdapter(mock.base);
  t.after(async () => {
    adapter.stop();
    await mock.close();
  });

  let changes = 0;
  let barrierHits = 0;
  adapter.onEvents(BARRIER_KEY, (ev) => {
    if (ev !== null) barrierHits += 1;
  });
  adapter.start(() => {
    changes += 1;
  });
  await waitUntil(
    "initial refresh",
    () => mock.rootQueries() >= 1 && mock.subQueries() >= 1 && mock.connected() === 1 && adapter.sessions.some((s) => s.key === ROOT_KEY),
  );
  mock.push("hello", { version: 1 });
  await waitUntil("live", () => adapter.live);

  const flushBarrier = async (tag: string) => {
    const before = barrierHits;
    mock.push("event", {
      event: { id: `b-${tag}`, session: BARRIER_KEY, ts: 2100, kind: "assistant_message", text: "sync" },
    });
    await waitUntil(`barrier ${tag}`, () => barrierHits > before);
  };

  const agent = makeRootAgent();
  const pids = new Map<string, number | undefined>([[agent.key, 9102]]);

  // Initial: C1 (idle), G1 (work), C2 (work) -> total 3, working 2.
  const [s0] = adapter.enrich([agent], pids);
  assert.equal(s0?.subagents, 3, `expected total subagents === 3, got ${s0?.subagents}`);
  assert.equal(s0?.subagentsWorking, 2, `expected working subagents === 2 (G1 + C2), got ${s0?.subagentsWorking}`);

  // G1 transitions work -> idle; sibling C2 is still working -> subagentsWorking drops from 2 to 1.
  const changesBeforeG1Idle = changes;
  mock.push("session", {
    session: { key: "claude:g1", harness: "claude", parent: "claude:c1", updated_at: 1300, status: "idle" },
  });
  await flushBarrier("g1-idle");
  assert.ok(changes > changesBeforeG1Idle, "grandchild work -> idle transition must notify onChange");
  const [s1] = adapter.enrich([agent], pids);
  assert.equal(s1?.subagents, 3);
  assert.equal(s1?.subagentsWorking, 1);

  // C2 transitions work -> idle -> subagentsWorking drops cleanly to 0 while total stays 3.
  const changesBeforeC2Idle = changes;
  mock.push("session", {
    session: { key: "claude:c2", harness: "claude", parent: ROOT_KEY, updated_at: 1400, status: "idle" },
  });
  await flushBarrier("c2-idle");
  assert.ok(changes > changesBeforeC2Idle, "sibling work -> idle transition must notify onChange");
  const [s2] = adapter.enrich([agent], pids);
  assert.equal(s2?.subagents, 3);
  assert.equal(s2?.subagentsWorking, 0);

  // G1 resumes idle -> work -> root subagentsWorking immediately jumps to 1, then drops cleanly back to 0.
  mock.push("session", {
    session: { key: "claude:g1", harness: "claude", parent: "claude:c1", updated_at: 1500, status: "work" },
  });
  await flushBarrier("g1-work");
  assert.equal(adapter.enrich([agent], pids)[0]?.subagentsWorking, 1);

  mock.push("session", {
    session: { key: "claude:g1", harness: "claude", parent: "claude:c1", updated_at: 1600, status: "idle" },
  });
  await flushBarrier("g1-idle-2");
  const [sFinal] = adapter.enrich([agent], pids);
  assert.equal(sFinal?.subagents, 3);
  assert.equal(sFinal?.subagentsWorking, 0);
});

test("B-SUB-01c: UnifloAdapter reflects live SSE tool_call / user_message / assistant_message events on known child and grandchild sessions before any session frame arrives", async (t) => {
  const root: UnifloSession = {
    key: ROOT_KEY,
    harness: "claude",
    cwd: "/tmp/subagent-rollup-demo",
    pid: 9103,
    updated_at: 1000,
    status: "idle",
  };
  const barrier: UnifloSession = {
    key: BARRIER_KEY,
    harness: "claude",
    cwd: "/tmp/subagent-barrier",
    pid: 9197,
    updated_at: 900,
    status: "idle",
  };
  const childKey = "claude:c-live-1";
  const grandKey = "claude:g-live-1";
  const initialSubs: UnifloSession[] = [
    { key: childKey, harness: "claude", parent: ROOT_KEY, updated_at: 1100, status: "idle" },
    { key: grandKey, harness: "claude", parent: childKey, updated_at: 1150, status: "idle" },
  ];

  const mock = await createMockUniflo({ roots: [root, barrier], subs: initialSubs });
  const adapter = new UnifloAdapter(mock.base);
  t.after(async () => {
    adapter.stop();
    await mock.close();
  });

  let changes = 0;
  let barrierHits = 0;
  // Subscribe ONLY to the unrelated barrier session — zero listeners on childKey or grandKey!
  adapter.onEvents(BARRIER_KEY, (ev) => {
    if (ev !== null) barrierHits += 1;
  });
  adapter.start(() => {
    changes += 1;
  });
  await waitUntil(
    "initial refresh",
    () => mock.rootQueries() >= 1 && mock.subQueries() >= 1 && mock.connected() === 1 && adapter.sessions.some((s) => s.key === ROOT_KEY),
  );
  mock.push("hello", { version: 1 });
  await waitUntil("live", () => adapter.live);

  const flushBarrier = async (tag: string) => {
    const before = barrierHits;
    mock.push("event", {
      event: { id: `bar-${tag}`, session: BARRIER_KEY, ts: 2200, kind: "assistant_message", text: "sync" },
    });
    await waitUntil(`barrier ${tag}`, () => barrierHits > before);
  };

  const agent = makeRootAgent();
  const pids = new Map<string, number | undefined>([[agent.key, 9103]]);
  assert.equal(adapter.enrich([agent], pids)[0]?.subagentsWorking ?? 0, 0);

  const liveEvents: Array<{ kind: "tool_call" | "user_message" | "assistant_message"; extra: Record<string, unknown> }> = [
    { kind: "tool_call", extra: { tool: "bash", input: { cmd: "pwd" } } },
    { kind: "user_message", extra: { text: "continue task" } },
    { kind: "assistant_message", extra: { text: "running step" } },
  ];

  let ts = 3000;
  for (const item of liveEvents) {
    ts += 10;
    const changesBefore = changes;
    const subQueriesBefore = mock.subQueries();
    mock.push("event", {
      event: { id: `ev-${item.kind}-${ts}`, session: childKey, ts, kind: item.kind, ...item.extra },
    });
    await flushBarrier(`child-${item.kind}`);

    const workingCount = adapter.childCounts.get(ROOT_KEY)?.[1] ?? 0;
    assert.ok(
      workingCount >= 1,
      `B-SUB-01: SSE ${item.kind} event on known child ${childKey} must mark root ${ROOT_KEY} working immediately (got subagentsWorking=${workingCount})`,
    );
    assert.ok(
      (adapter.enrich([agent], pids)[0]?.subagentsWorking ?? 0) >= 1,
      `B-SUB-01: enrich() after SSE ${item.kind} on ${childKey} must report subagentsWorking >= 1`,
    );
    assert.ok(changes > changesBefore, `SSE ${item.kind} on idle child must fire onChange`);
    assert.equal(mock.subQueries(), subQueriesBefore, "in-place live child event must not require extra is:sub fetch");

    // Reset child back to idle via session frame before testing the next event kind.
    ts += 10;
    mock.push("session", {
      session: { key: childKey, harness: "claude", parent: ROOT_KEY, updated_at: ts, status: "idle" },
    });
    await flushBarrier(`reset-${item.kind}`);
    assert.equal(adapter.childCounts.get(ROOT_KEY)?.[1] ?? 0, 0);
  }

  // Live tool_call on known grandchild must also propagate to root immediately.
  ts += 10;
  mock.push("event", {
    event: { id: `ev-grand-${ts}`, session: grandKey, ts, kind: "tool_call", tool: "read" },
  });
  await flushBarrier("grandchild-tool");
  assert.ok(
    (adapter.childCounts.get(ROOT_KEY)?.[1] ?? 0) >= 1,
    `B-SUB-01: SSE tool_call on grandchild ${grandKey} must roll up to root ${ROOT_KEY} immediately`,
  );
});

test("B-SUB-01d: UnifloAdapter shortens is:sub refresh cadence to <= 6000ms while any subagent is working", async (t) => {
  const root: UnifloSession = {
    key: ROOT_KEY,
    harness: "claude",
    cwd: "/tmp/subagent-rollup-demo",
    pid: 9104,
    updated_at: 1000,
    status: "idle",
  };
  const workingSub: UnifloSession = {
    key: "claude:c-cadence-1",
    harness: "claude",
    parent: ROOT_KEY,
    updated_at: 1100,
    status: "work",
  };

  const mock = await createMockUniflo({ roots: [root], subs: [workingSub] });
  const adapter = new UnifloAdapter(mock.base);
  const origDateNow = Date.now;
  t.after(async () => {
    Date.now = origDateNow;
    adapter.stop();
    await mock.close();
  });

  adapter.start(() => {});
  await waitUntil(
    "initial refresh",
    () => mock.rootQueries() >= 1 && mock.subQueries() >= 1 && adapter.childCounts.get(ROOT_KEY)?.[1] === 1,
  );
  assert.equal(adapter.childCounts.get(ROOT_KEY)?.[1], 1);

  const subQueriesBefore = mock.subQueries();
  // Server transitions subagent to idle (simulating polling recovery when SSE session frame was missed).
  mock.setSubs([{ ...workingSub, updated_at: 2000, status: "idle" }]);

  // Advance virtual wall-clock by 6050ms (> 6000ms target cadence, well under legacy 20000ms interval).
  Date.now = () => origDateNow() + 6_050;
  try {
    await (adapter as unknown as { refreshOnce(): Promise<void> }).refreshOnce();
  } finally {
    Date.now = origDateNow;
  }

  assert.ok(
    mock.subQueries() > subQueriesBefore,
    `B-SUB-01: while subagents are working, is:sub refresh cadence must shorten to <= 6000ms (queries stayed ${mock.subQueries()} after 6050ms)`,
  );
  const agent = makeRootAgent();
  const [enriched] = adapter.enrich([agent], new Map([[agent.key, 9104]]));
  assert.equal(enriched?.subagentsWorking ?? 0, 0, "shortened is:sub recovery poll must clear finished working subagent");
});
