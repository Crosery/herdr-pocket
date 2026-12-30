/**
 * Permanent P0 Local-RPC Hot-Path Caching & Equivalence Suite (`t093`):
 * Verifies:
 *   1. `RevisionHotCache`: single-flight coalescing, revision stamp invalidation, per-tag isolation,
 *      late-flight fencing, error non-poisoning, LRU bound, and opt-in `getStale` fallback.
 *   2. `SessionRpcReader` + `SessionProjectedCache`: live-SSE projected head reuse (0 reads, 0 projections),
 *      wider-limit reuse (`limit=100 -> limit=40` pos-safe slice), instant miss on `sessionRevision` /
 *      `projectionRevision` / owner switch, non-live polling mode zero staleness, paginated `before` single-flight.
 *   3. `CachedModelCatalog` / `ModelCatalogMemoProxy`: single-flight + fast `statSync` stamp across
 *      windows/agents, instant miss on disk file modification, `refresh: true` bypass, error/pending non-cache.
 *   4. `Host` end-to-end `session.children` + `agent.usage` (lite & full) + `QuotaProjectionMemo`:
 *      100% data equivalence cold vs hot, per-parent invalidation isolation, instant miss on turn/state change.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { Agent, ConvEvent, SubSession } from "@herdr-pocket/protocol";
import {
  CachedModelCatalog,
  ModelCatalogMemoProxy,
  QuotaProjectionMemo,
  RevisionHotCache,
  type ModelCatalogResultLike,
} from "../src/hotReadCache.ts";
import { Host } from "../src/host.ts";
import { SessionRpcReader } from "../src/sessionRpc.ts";
import { sessionOwner } from "../src/sessionReadPolicy.ts";
import { clearUsageCachesForTest, getAgentUsageReport } from "../src/usage.ts";

function makeAgent(id = "a1", sessionKey = "codex:sess-1", overrides: Partial<Agent> = {}): Agent {
  return {
    key: `host-c/hc:${id}`,
    deviceId: "host-c",
    source: "hc",
    localId: id,
    name: id,
    harness: "codex",
    status: "idle",
    cwd: "/workspace/demo",
    programPid: 4201,
    sessionKey,
    turn: 2,
    model: "gpt-5.4",
    updatedAt: 1_700_000_000_000,
    isShell: false,
    ...overrides,
  } as Agent;
}

function makeEvents(sessionKey: string, count: number): ConvEvent[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `ev-${i}`,
    ts: 10_000 + i * 10,
    pos: String(i + 1),
    session: sessionKey,
    kind: i % 2 === 0 ? "user_message" : "assistant_message",
    text: `synthetic payload ${i} `.repeat(12),
  })) as ConvEvent[];
}

describe("t093 Hostd local RPC hot-path caches & zero-staleness invariants", () => {
  test("RevisionHotCache: single-flight, tag isolation, late-flight fence, stale fallback & LRU bound", async () => {
    let nowMs = 1_000;
    const cache = new RevisionHotCache<string>({ maxEntries: 3, now: () => nowMs });
    let loads = 0;

    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    const concurrent = Array.from({ length: 5 }, () =>
      cache.getOrLoad("k1", { revision: "r1", ttlMs: 10_000, tags: ["parent-A"] }, async () => {
        loads += 1;
        await gate;
        return "val-r1";
      }),
    );
    releaseFirst();
    const vals = await Promise.all(concurrent);
    assert.deepEqual(vals, ["val-r1", "val-r1", "val-r1", "val-r1", "val-r1"]);
    assert.equal(loads, 1);

    assert.equal(await cache.getOrLoad("k1", { revision: "r1", ttlMs: 10_000, tags: ["parent-A"] }, async () => { loads += 1; return "bad"; }), "val-r1");
    assert.equal(loads, 1);

    assert.equal(await cache.getOrLoad("k1", { revision: "r2", ttlMs: 10_000, tags: ["parent-A"] }, async () => { loads += 1; return "val-r2"; }), "val-r2");
    assert.equal(loads, 2);

    // Stale fallback stays available after TTL expires (within stale window) and vanishes past stale window.
    nowMs += 12_000;
    assert.equal(cache.getStale("k1", 30_000), "val-r2");
    nowMs += 30_000;
    assert.equal(cache.getStale("k1", 30_000), undefined);

    await cache.getOrLoad("kB", { revision: "r1", ttlMs: 10_000, tags: ["parent-B"] }, async () => { loads += 1; return "val-B"; });
    assert.equal(loads, 3);
    cache.invalidateTag("parent-A");
    assert.equal(await cache.getOrLoad("kB", { revision: "r1", ttlMs: 10_000, tags: ["parent-B"] }, async () => { loads += 1; return "bad"; }), "val-B");
    assert.equal(loads, 3, "invalidating parent-A must not evict parent-B");

    let releaseStale!: () => void;
    const staleGate = new Promise<void>((r) => { releaseStale = r; });
    const staleFlight = cache.getOrLoad("k-fence", { revision: "r1", ttlMs: 10_000, tags: ["tag-F"] }, async () => {
      loads += 1;
      await staleGate;
      return "stale-val";
    });
    cache.invalidateTag("tag-F");
    releaseStale();
    assert.equal(await staleFlight, "stale-val");
    const afterFence = await cache.getOrLoad("k-fence", { revision: "r1", ttlMs: 10_000, tags: ["tag-F"] }, async () => {
      loads += 1;
      return "fresh-val";
    });
    assert.equal(afterFence, "fresh-val", "stale invalidated flight must never poison cache");

    await assert.rejects(() => cache.getOrLoad("k-err", { revision: "r1", ttlMs: 10_000 }, async () => { throw new Error("boom"); }));
    assert.equal(await cache.getOrLoad("k-err", { revision: "r1", ttlMs: 10_000 }, async () => "recovered"), "recovered");

    for (let i = 0; i < 6; i += 1) {
      nowMs += 10;
      await cache.getOrLoad(`lru-${i}`, { revision: "r1", ttlMs: 10_000 }, async () => `v-${i}`);
    }
    assert.equal(cache.size, 3);
    assert.ok(cache.stats().evictions >= 3);
  });

  test("SessionRpcReader: live-SSE projected head reuse, narrower slice, instant invalidation & before single-flight", async () => {
    let ag = makeAgent("a1", "codex:s1");
    let rawEvents = makeEvents("codex:s1", 100);
    let rev = 1;
    let projRev = 1;
    let live = true;
    let lineageOk = true;
    let readCalls = 0;
    let projectCalls = 0;
    let observeCalls = 0;

    const reader = new SessionRpcReader({
      target: async () => ({ agent: ag, owner: sessionOwner(ag), key: ag.sessionKey!, lineage: () => lineageOk }),
      current: () => ag,
      revision: () => rev,
      isLive: () => live,
      projectionRevision: () => projRev,
      read: async (_key, limit, before) => {
        readCalls += 1;
        if (before) {
          await new Promise((r) => setTimeout(r, 10));
          return { events: rawEvents.slice(0, Math.min(limit, 20)), more: false, nextBefore: null };
        }
        const slice = rawEvents.slice(-limit);
        return {
          events: slice,
          more: slice.length < rawEvents.length,
          nextBefore: slice.length < rawEvents.length ? slice[0]?.pos ?? null : null,
        };
      },
      observe: () => { observeCalls += 1; },
      project: (ev) => { projectCalls += 1; return [ev]; },
      missing: () => undefined,
    });

    const full100 = await reader.events({ agent: ag.key, limit: 100 });
    assert.equal(full100.events.length, 100);
    assert.equal(readCalls, 1);
    assert.equal(observeCalls, 1);
    assert.equal(projectCalls, 100);

    const hot100 = await reader.events({ agent: ag.key, limit: 100 });
    assert.deepEqual(hot100, full100, "hot read must be 100% bit-exact equivalent");
    assert.equal(readCalls, 1);
    assert.equal(projectCalls, 100);

    const hot40 = await reader.events({ agent: ag.key, limit: 40 });
    assert.equal(hot40.events.length, 40);
    assert.equal(hot40.events[0]?.id, "ev-60");
    assert.equal(hot40.more, true);
    assert.equal(hot40.nextBefore, "61");
    assert.equal(readCalls, 1);

    rawEvents = [...rawEvents, { id: "ev-100", ts: 20_000, pos: "101", session: "codex:s1", kind: "assistant_message", text: "delta-new" } as ConvEvent];
    rev += 1;
    const afterAppend = await reader.events({ agent: ag.key, limit: 100 });
    assert.equal(readCalls, 2);
    assert.equal(afterAppend.events.at(-1)?.id, "ev-100");

    projRev += 1;
    await reader.events({ agent: ag.key, limit: 100 });
    assert.equal(readCalls, 3);

    ag = makeAgent("a1", "codex:s2", { programPid: 4202 });
    rawEvents = makeEvents("codex:s2", 5);
    const switched = await reader.events({ agent: ag.key, limit: 100 });
    assert.equal(switched.sessionKey, "codex:s2");
    assert.equal(switched.events.length, 5);
    assert.equal(readCalls, 4);

    const beforeReadsStart = readCalls;
    const beforePage = await reader.events({ agent: ag.key, limit: 20, before: "5" });
    assert.equal(readCalls - beforeReadsStart, 1);
    assert.equal(beforePage.sessionKey, "codex:s2");

    live = false;
    rawEvents = [...rawEvents, { id: "ev-poll-new", ts: 30_000, pos: "6", session: "codex:s2", kind: "assistant_message", text: "poll" } as ConvEvent];
    const pollRes = await reader.events({ agent: ag.key, limit: 100 });
    assert.equal(pollRes.events.at(-1)?.id, "ev-poll-new");
  });

  test("CachedModelCatalog / ModelCatalogMemoProxy: single-flight, fast statSync invalidation & refresh bypass", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-t093-models-"));
    try {
      const codexDir = join(tmp, ".codex");
      mkdirSync(codexDir, { recursive: true });
      const catalogPath = join(codexDir, "models_cache.json");
      writeFileSync(catalogPath, JSON.stringify({ models: [{ slug: "gpt-5.4" }] }));

      let upstreamCalls = 0;
      let releaseFirst!: () => void;
      const gate = new Promise<void>((r) => { releaseFirst = r; });
      const env: NodeJS.ProcessEnv = { HOME: tmp, CODEX_HOME: codexDir, PATH: process.env.PATH };
      const proxy = new CachedModelCatalog({
        read: async (): Promise<ModelCatalogResultLike> => {
          upstreamCalls += 1;
          if (upstreamCalls === 1) await gate;
          return {
            models: [{ id: `model-v${upstreamCalls}`, label: `v${upstreamCalls}`, source: "catalog" }],
            inputStamp: `stamp-${upstreamCalls}`,
          };
        },
      });

      const concurrent = Promise.all([
        proxy.read({ harness: "codex", cwd: tmp, env }),
        proxy.read({ harness: "codex", cwd: tmp, env }),
        proxy.read({ harness: "codex", cwd: tmp, env }),
      ]);
      releaseFirst();
      const [c1, c2, c3] = await concurrent;
      assert.equal(upstreamCalls, 1);
      assert.deepEqual(c1.models, c2.models);
      assert.deepEqual(c2.models, c3.models);

      const hot = await proxy.read({ harness: "codex", cwd: tmp, env });
      assert.equal(upstreamCalls, 1);
      assert.equal(hot.models[0]?.id, "model-v1");

      writeFileSync(catalogPath, JSON.stringify({ models: [{ slug: "gpt-5.4" }, { slug: "gpt-5.5-pro" }] }));
      const afterDiskWrite = await proxy.read({ harness: "codex", cwd: tmp, env });
      assert.equal(upstreamCalls, 2);
      assert.equal(afterDiskWrite.models[0]?.id, "model-v2");

      const refreshed = await proxy.read({ harness: "codex", cwd: tmp, env, refresh: true });
      assert.equal(upstreamCalls, 3);
      assert.equal(refreshed.models[0]?.id, "model-v3");

      let errCalls = 0;
      const errProxy = new ModelCatalogMemoProxy({
        read: async () => {
          errCalls += 1;
          return errCalls === 1
            ? { models: [], inputStamp: "e1", error: "catalog_probe_failed" }
            : { models: [{ id: "ok", label: "ok", source: "catalog" }], inputStamp: "e2" };
        },
      });
      assert.equal((await errProxy.read({ harness: "codex", cwd: tmp, env })).error, "catalog_probe_failed");
      assert.equal((await errProxy.read({ harness: "codex", cwd: tmp, env })).models[0]?.id, "ok");
      assert.equal(errCalls, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Host end-to-end session.children & agent.usage (lite/full) hot caching & per-parent invalidation", async (t: TestContext) => {
    clearUsageCachesForTest();
    const h = new Host({
      autoStartUniflo: false,
      log() {},
      config: { deviceId: "host-c", name: "host-c", server: "https://pocket.example.com", token: "fixture" },
    });
    t.after(() => { h.stop(); clearUsageCachesForTest(); });

    const a1 = makeAgent("a1", "codex:p1");
    const a2 = makeAgent("a2", "codex:p2");
    h["agents"] = [a1, a2];
    h["publish"] = () => {};
    h.sources = ["uniflo"];
    h.uniflo.live = true;

    const childCalls: Record<string, number> = { "codex:p1": 0, "codex:p2": 0 };
    let p1SubCount = 1;
    h.uniflo.allowsListedChild = () => true;
    h.uniflo.children = async (parentKey) => {
      childCalls[parentKey] = (childCalls[parentKey] ?? 0) + 1;
      const count = parentKey === "codex:p1" ? p1SubCount : 1;
      return Array.from({ length: count }, (_, i): SubSession => ({
        key: `${parentKey}:sub-${i}`,
        parent: parentKey,
        harness: "codex",
        title: `worker-${i}`,
        status: "working",
        updatedAt: 1000 + i,
        children: 0,
      }));
    };

    const [c1, c2, c3] = await Promise.all([
      h["handlers"]["session.children"]({ agent: a1.key }, "v1"),
      h["handlers"]["session.children"]({ agent: a1.key }, "v2"),
      h["handlers"]["session.children"]({ agent: a1.key }, "v3"),
    ]);
    assert.equal(childCalls["codex:p1"], 1);
    assert.deepEqual(c1, c2);
    assert.deepEqual(c2, c3);

    await h["handlers"]["session.children"]({ agent: a2.key }, "v1");
    assert.equal(childCalls["codex:p2"], 1);

    p1SubCount = 2;
    h.uniflo.onChildrenChanged?.("codex:p1");
    const p1Fresh = await h["handlers"]["session.children"]({ agent: a1.key }, "v1");
    const p2Hot = await h["handlers"]["session.children"]({ agent: a2.key }, "v1");
    assert.equal(p1Fresh.sessions.length, 2);
    assert.equal(childCalls["codex:p1"], 2);
    assert.equal(p2Hot.sessions.length, 1);
    assert.equal(childCalls["codex:p2"], 1, "invalidating p1 must NEVER evict p2");

    let usageCalls = 0;
    h.uniflo.sessionUsage = async (_key, opts) => {
      usageCalls += 1;
      const isLite = Boolean(opts?.skipModels && opts?.includeSubagents === false);
      return {
        turns: h["agents"][0]!.turn ?? 1,
        steps: 10,
        prompts: 2,
        input: 5000,
        output: 1200,
        cacheRead: 3000,
        cacheWrite: 100,
        reasoning: 200,
        costUsd: 0.12,
        unpricedSteps: 0,
        model: "gpt-5.4",
        models: isLite ? [] : [{ model: "gpt-5.4", turns: 2, steps: 10, input: 5000, output: 1200, cacheRead: 3000, cacheWrite: 100, reasoning: 200, costUsd: 0.12, unpricedSteps: 0 }],
        ...(isLite ? {} : { subagentCount: 2 }),
      };
    };
    h.uniflo.usage = async () => ({
      rows: [],
      total: { key: "total", label: "total", sessions: 1, turns: 2, steps: 10, prompts: 2, input: 5000, output: 1200, cacheRead: 3000, cacheWrite: 100, reasoning: 200, costUsd: 0.12, unpricedSteps: 0 },
    });

    const [u1, u2, u3] = await Promise.all([
      h["handlers"]["agent.usage"]({ agent: a1.key, lite: true }, "v1"),
      h["handlers"]["agent.usage"]({ agent: a1.key, lite: true }, "v2"),
      h["handlers"]["agent.usage"]({ agent: a1.key, lite: true }, "v3"),
    ]);
    assert.equal(usageCalls, 1);
    assert.deepEqual(u1, u2);
    assert.deepEqual(u2, u3);

    const uHot = await h["handlers"]["agent.usage"]({ agent: a1.key, lite: true }, "v1");
    assert.equal(usageCalls, 1);
    const directBaseline = await getAgentUsageReport(a1, { uniflo: h.uniflo, unifloReady: true, sessionKey: a1.sessionKey, lite: true });
    assert.deepEqual(uHot, directBaseline);

    const uFull = await h["handlers"]["agent.usage"]({ agent: a1.key, lite: false }, "v1");
    assert.equal(uFull.models.length, 1);
    assert.equal(uFull.session?.subagentCount, 2);

    const callsBeforeTurn = usageCalls;
    h["agents"] = [{ ...a1, turn: 3 }, a2];
    const uAfterTurn = await h["handlers"]["agent.usage"]({ agent: a1.key, lite: true }, "v1");
    assert.equal(usageCalls, callsBeforeTurn + 1);
    assert.equal(uAfterTurn.session?.turns, 3);

    const qMemo = new QuotaProjectionMemo(4);
    let qRuns = 0;
    const bar1 = qMemo.getOrCompute("rev1:100:2", "codex", "gpt-5.4", () => { qRuns += 1; return [{ provider: "openai", label: "5h", usedPct: 10 }]; });
    const bar2 = qMemo.getOrCompute("rev1:100:2", "codex", "gpt-5.4", () => { qRuns += 1; return []; });
    assert.equal(qRuns, 1);
    assert.equal(bar1, bar2);
    qMemo.getOrCompute("rev2:200:2", "codex", "gpt-5.4", () => { qRuns += 1; return [{ provider: "openai", label: "5h", usedPct: 25 }]; });
    assert.equal(qRuns, 2);
  });
});
