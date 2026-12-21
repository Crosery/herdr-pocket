/**
 * Permanent P0 Regression & PBT Suite for Memory Hit-Rate Stats & Relay API Contract (`v0.3.46-beta.2` Track 9).
 *
 * Covers:
 * - Zero-recall divide-by-zero protection (0 recalls => `utilizationRatePct === 0`, node hit-rate `null`, badge `"尚未召回"`, never `NaN%`)
 * - Accurate Relay stats propagation (`totalRecalls`, `totalUseful`, `utilizationRatePct`, `highHitNodes`,
 *   `needsVerificationNodes`, `neverRecalledNodes`, `unhitNodes`, `effectiveUtilizationPct`, `recalledRatePct`)
 * - Per-node `recallCount`, `usefulCount`, `lastRecalledAt`, `lastUsedAt` persistence across SQLite reload & REST
 * - REST `GET /v1/assistant/memories` (`hitBucket`, `sort`) & `GET /v1/assistant/memories/stats` viewer-only auth fence
 * - RFC A1 invariant: recall & useful hit updates NEVER drift `confidence` or `sourceCount`
 * - 200-round seeded property-based testing (PBT) verifying partition invariants & strict deterministic total ordering
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  ASSISTANT_MEMORY_HIT_RATE,
  classifyMemoryHitBucket,
  compareMemoryNodesBySort,
  computeMemoryMeshHitSummary,
  computeMemoryNodeHitRatePct,
  computeMemoryUtilizationRatePct,
  formatMemoryHitRateBadge,
  formatMemoryUsagePair,
  matchesMemoryHitFilter,
  normalizeMemoryHitCount,
  type AssistantMemoryListResponse,
  type AssistantMemoryMeshStats,
  type AssistantMemoryNode,
  type AssistantMemorySortKey,
} from "@herdr-pocket/protocol";
import { Sealer } from "../src/assistant/configstore.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const BASE_NOW = Date.parse("2026-12-20T10:00:00+08:00");
const PBT_ROUNDS = 200;
const PBT_SEED = 0x20260909;

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hp-relay-hitrate-"));
  const dbPath = join(dir, "relay.db");
  const store = new Store(dbPath);
  const sealer = new Sealer(`${dbPath}.key`);
  let nowMs = BASE_NOW;
  const mesh = store.memoryMesh(sealer, { now: () => nowMs });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    dbPath,
    store,
    sealer,
    mesh,
    setNow: (v: number) => {
      nowMs = v;
    },
  };
}

test("HITRATE-01: zero-recall safety, malformed count sanitization & boundary clamping prevent NaN% and misleading 0%", () => {
  assert.equal(normalizeMemoryHitCount(undefined), 0);
  assert.equal(normalizeMemoryHitCount(Number.NaN), 0);
  assert.equal(normalizeMemoryHitCount(Number.POSITIVE_INFINITY), 0);
  assert.equal(normalizeMemoryHitCount(-7), 0);
  assert.equal(normalizeMemoryHitCount(3.9), 3);

  assert.equal(computeMemoryUtilizationRatePct(0, 0), 0);
  assert.equal(computeMemoryUtilizationRatePct(5, 0), 0);
  assert.equal(computeMemoryUtilizationRatePct(3, 4), 75);
  assert.equal(computeMemoryUtilizationRatePct(9, 4), ASSISTANT_MEMORY_HIT_RATE.percentScale);

  // Never-recalled item MUST return null hit rate and "尚未召回", never "0%" or "NaN%"
  const virgin = { recallCount: 0, usefulCount: 0 };
  assert.equal(computeMemoryNodeHitRatePct(virgin), null);
  assert.equal(classifyMemoryHitBucket(virgin), "never_recalled");
  assert.equal(formatMemoryUsagePair(virgin), "采用 0 次 · 召回 0 次");
  assert.equal(formatMemoryHitRateBadge(virgin), "尚未召回");
  assert.equal(formatMemoryHitRateBadge(virgin).includes("NaN"), false);
  assert.equal(formatMemoryHitRateBadge(virgin).includes("0%"), false);

  // Recalled but never adopted => 0% hit rate & needs_verification
  const recalledZero = { recallCount: 5, usefulCount: 0 };
  assert.equal(computeMemoryNodeHitRatePct(recalledZero), 0);
  assert.equal(classifyMemoryHitBucket(recalledZero), "needs_verification");
  assert.equal(formatMemoryUsagePair(recalledZero), "采用 0 次 · 召回 5 次");
  assert.equal(formatMemoryHitRateBadge(recalledZero), "命中率 0%");

  // Boundary at 50% threshold
  assert.equal(classifyMemoryHitBucket({ recallCount: 4, usefulCount: 1 }), "needs_verification"); // 25%
  assert.equal(classifyMemoryHitBucket({ recallCount: 4, usefulCount: 2 }), "high_hit"); // 50%
  assert.equal(classifyMemoryHitBucket({ recallCount: 3, usefulCount: 2 }), "high_hit"); // 67%
  assert.equal(formatMemoryHitRateBadge({ recallCount: 3, usefulCount: 2 }), "命中率 67%");

  // Direct useful without recall lag => never NaN, classified as high_hit
  const directUseful = { recallCount: 0, usefulCount: 2 };
  assert.equal(computeMemoryNodeHitRatePct(directUseful), null);
  assert.equal(classifyMemoryHitBucket(directUseful), "high_hit");
  assert.equal(formatMemoryHitRateBadge(directUseful), "已采用 2 次");
});

test("HITRATE-02: MemoryMeshStore computes accurate stats, persists usefulCount/lastUsedAt across reload, and preserves RFC A1", (t) => {
  const { dbPath, sealer, mesh } = makeFixture(t);

  // Empty store baseline
  const emptyStats = mesh.stats(BASE_NOW);
  assert.equal(emptyStats.totalNodes, 0);
  assert.equal(emptyStats.totalRecalls, 0);
  assert.equal(emptyStats.totalUseful, 0);
  assert.equal(emptyStats.utilizationRatePct, 0);
  assert.equal(emptyStats.highHitNodes, 0);
  assert.equal(emptyStats.needsVerificationNodes, 0);
  assert.equal(emptyStats.neverRecalledNodes, 0);
  assert.equal(emptyStats.unhitNodes, 0);

  const nHigh = mesh.create(
    { fact: "正式版发版前必须经我确认，默认只发测试版", category: "发布", authority: "owner", pinned: true },
    { nowMs: BASE_NOW - 10_000, skipAutoLinks: true },
  ).node;
  const nVerify = mesh.create(
    { fact: "每周二提醒整理日志归档", category: "日程", authority: "assistant" },
    { nowMs: BASE_NOW - 8_000, skipAutoLinks: true },
  ).node;
  const nNever = mesh.create(
    { fact: "冬天出差偏爱手冲浅烘咖啡", category: "偏好", authority: "assistant" },
    { nowMs: BASE_NOW - 6_000, skipAutoLinks: true },
  ).node;

  const confBefore = new Map([
    [nHigh.id, nHigh.confidence],
    [nVerify.id, nVerify.confidence],
    [nNever.id, nNever.confidence],
  ]);

  // nHigh: 4 recalls, 3 useful (75% -> high_hit)
  for (let i = 0; i < 4; i += 1) {
    mesh.recordFilteredRecall([nHigh.id], BASE_NOW - 5_000 + i * 100);
  }
  for (let i = 0; i < 3; i += 1) {
    mesh.recordUsefulHits([nHigh.id], BASE_NOW - 4_000 + i * 100);
  }

  // nVerify: 4 recalls, 1 useful (25% -> needs_verification)
  for (let i = 0; i < 4; i += 1) {
    mesh.recordFilteredRecall([nVerify.id], BASE_NOW - 3_000 + i * 100);
  }
  mesh.recordUsefulHits([nVerify.id], BASE_NOW - 2_000);

  // nNever: 0 recalls, 0 useful (never_recalled)
  const listed = mesh.list({ nowMs: BASE_NOW });
  assert.equal(listed.stats.totalNodes, 3);
  assert.equal(listed.stats.totalRecalls, 8);
  assert.equal(listed.stats.totalUseful, 4);
  assert.equal(listed.stats.totalRecallHits, 8);
  assert.equal(listed.stats.totalUsefulHits, 4);
  assert.equal(listed.stats.utilizationRatePct, 50); // round(4 / 8 * 100)
  assert.equal(listed.stats.highHitNodes, 1);
  assert.equal(listed.stats.needsVerificationNodes, 1);
  assert.equal(listed.stats.neverRecalledNodes, 1);
  assert.equal(listed.stats.unhitNodes, 1);
  assert.equal(listed.stats.recalledNodes, 2);
  assert.equal(listed.stats.usefulNodes, 2);

  // Per-node timestamps & RFC A1 invariance
  const highAfter = listed.nodes.find((n) => n.id === nHigh.id)!;
  const verifyAfter = listed.nodes.find((n) => n.id === nVerify.id)!;
  const neverAfter = listed.nodes.find((n) => n.id === nNever.id)!;
  assert.equal(highAfter.recallCount, 4);
  assert.equal(highAfter.usefulCount, 3);
  assert.equal(highAfter.lastRecalledAt, BASE_NOW - 4_700);
  assert.equal(highAfter.lastUsedAt, BASE_NOW - 3_800);
  assert.equal(verifyAfter.recallCount, 4);
  assert.equal(verifyAfter.usefulCount, 1);
  assert.equal(verifyAfter.lastUsedAt, BASE_NOW - 2_000);
  assert.equal(neverAfter.recallCount, 0);
  assert.equal(neverAfter.usefulCount, 0);
  assert.equal(neverAfter.lastRecalledAt, undefined);
  assert.equal(neverAfter.lastUsedAt, undefined);

  for (const n of listed.nodes) {
    assert.equal(n.confidence, confBefore.get(n.id), `RFC A1: confidence must never drift for ${n.id}`);
    assert.equal(n.sourceCount, 1, `RFC A1: sourceCount must never drift for ${n.id}`);
  }

  // Reopen SQLite from disk to guarantee persistence of all hit-rate counters & timestamps
  const reopened = new Store(dbPath);
  try {
    const reloadedMesh = reopened.memoryMesh(sealer, { now: () => BASE_NOW + 1_000 });
    const reloaded = reloadedMesh.list({ nowMs: BASE_NOW + 1_000 });
    assert.equal(reloaded.stats.totalRecalls, 8);
    assert.equal(reloaded.stats.totalUseful, 4);
    assert.equal(reloaded.stats.utilizationRatePct, 50);
    assert.equal(reloaded.stats.highHitNodes, 1);
    assert.equal(reloaded.stats.needsVerificationNodes, 1);
    assert.equal(reloaded.stats.neverRecalledNodes, 1);
    const reloadedHigh = reloaded.nodes.find((n) => n.id === nHigh.id)!;
    assert.equal(reloadedHigh.usefulCount, 3);
    assert.equal(reloadedHigh.lastUsedAt, BASE_NOW - 3_800);
  } finally {
    reopened.close();
  }
});

test("HITRATE-03: Relay REST /v1/assistant/memories (hitBucket/sort) & /stats expose full hit-rate contract with viewer-only auth", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hp-relay-http-hitrate-"));
  const relay = new Relay({ dbPath: join(dir, "relay.db"), log: () => {}, releasePollIntervalMs: 0 });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const viewer = relay.store.createDevice({ kind: "viewer", name: "QAViewer" });
  const hostDev = relay.store.createDevice({ kind: "host", name: "QAHost" });

  // Viewer-only auth boundary on /v1/assistant/memories/stats
  for (const token of [undefined, hostDev.token]) {
    const r = await fetch(`http://127.0.0.1:${port}/v1/assistant/memories/stats`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    assert.equal(r.status, 401);
  }

  const mesh = relay["memoryMesh"];
  const nA = mesh.create(
    { fact: "高命中节点 A：汇报先给结论", category: "沟通", authority: "owner", pinned: true },
    { nowMs: BASE_NOW - 30_000, skipAutoLinks: true },
  ).node;
  const nB = mesh.create(
    { fact: "待验证节点 B：早间推长日报", category: "提醒", authority: "inferred" },
    { nowMs: BASE_NOW - 20_000, skipAutoLinks: true },
  ).node;
  const nC = mesh.create(
    { fact: "未召回节点 C：冬季出差咖啡偏好", category: "日常", authority: "assistant" },
    { nowMs: BASE_NOW - 10_000, skipAutoLinks: true },
  ).node;

  // A: 5 recalls, 4 useful (80%, high_hit)
  for (let i = 0; i < 5; i += 1) mesh.recordFilteredRecall([nA.id], BASE_NOW - 9_000 + i * 10);
  for (let i = 0; i < 4; i += 1) mesh.recordUsefulHits([nA.id], BASE_NOW - 8_000 + i * 10);
  // B: 6 recalls, 0 useful (0%, needs_verification + unhit)
  for (let i = 0; i < 6; i += 1) mesh.recordFilteredRecall([nB.id], BASE_NOW - 7_000 + i * 10);

  const authHeaders = { authorization: `Bearer ${viewer.token}` };

  const statsRes = (await (await fetch(`http://127.0.0.1:${port}/v1/assistant/memories/stats`, { headers: authHeaders })).json()) as {
    stats: AssistantMemoryMeshStats;
  };
  assert.equal(statsRes.stats.totalRecalls, 11);
  assert.equal(statsRes.stats.totalUseful, 4);
  assert.equal(statsRes.stats.utilizationRatePct, Math.round((4 / 11) * 100));
  assert.equal(statsRes.stats.highHitNodes, 1);
  assert.equal(statsRes.stats.needsVerificationNodes, 1);
  assert.equal(statsRes.stats.neverRecalledNodes, 1);
  assert.equal(statsRes.stats.unhitNodes, 2);

  // Filter: high_hit
  const highList = (await (
    await fetch(`http://127.0.0.1:${port}/v1/assistant/memories?hitBucket=high_hit`, { headers: authHeaders })
  ).json()) as AssistantMemoryListResponse;
  assert.deepEqual(highList.nodes.map((n) => n.id), [nA.id]);
  assert.equal(highList.nodes[0]?.usefulCount, 4);
  assert.equal(highList.nodes[0]?.recallCount, 5);
  assert.ok(typeof highList.nodes[0]?.lastUsedAt === "number");
  assert.ok(typeof highList.nodes[0]?.lastRecalledAt === "number");

  // Filter: needs_verification
  const verifyList = (await (
    await fetch(`http://127.0.0.1:${port}/v1/assistant/memories?hitBucket=needs_verification`, { headers: authHeaders })
  ).json()) as AssistantMemoryListResponse;
  assert.deepEqual(verifyList.nodes.map((n) => n.id), [nB.id]);

  // Filter: never_recalled
  const neverList = (await (
    await fetch(`http://127.0.0.1:${port}/v1/assistant/memories?hitBucket=never_recalled`, { headers: authHeaders })
  ).json()) as AssistantMemoryListResponse;
  assert.deepEqual(neverList.nodes.map((n) => n.id), [nC.id]);

  // Sort: recall_desc => B (6), A (5), C (0)
  const byRecall = (await (
    await fetch(`http://127.0.0.1:${port}/v1/assistant/memories?sort=recall_desc`, { headers: authHeaders })
  ).json()) as AssistantMemoryListResponse;
  assert.deepEqual(byRecall.nodes.map((n) => n.id), [nB.id, nA.id, nC.id]);

  // Sort: useful_desc => A (4), B (0, recalled), C (0, never recalled)
  const byUseful = (await (
    await fetch(`http://127.0.0.1:${port}/v1/assistant/memories?sort=useful_desc`, { headers: authHeaders })
  ).json()) as AssistantMemoryListResponse;
  assert.deepEqual(byUseful.nodes.map((n) => n.id), [nA.id, nB.id, nC.id]);

  // Sort: updated_desc => C (-10s), B (-20s), A (-30s)
  const byUpdated = (await (
    await fetch(`http://127.0.0.1:${port}/v1/assistant/memories?sort=updated_desc`, { headers: authHeaders })
  ).json()) as AssistantMemoryListResponse;
  assert.deepEqual(byUpdated.nodes.map((n) => n.id), [nC.id, nB.id, nA.id]);
});

test("HITRATE-04: consolidate() merges recallCount+usefulCount, excludes historical nodes from active stats, and preserves disjoint buckets even when recall===0 & useful>0", (t) => {
  const { mesh } = makeFixture(t);

  // 1. Consolidate near-duplicate nodes where survivor had 0 recall/useful and duplicate had 4 recalls + 3 useful.
  const survivor = mesh.create(
    {
      fact: "团队代码规范要求所有接口都补充完整参数说明文档",
      category: "规范",
      temporalKind: "understanding",
      authority: "assistant",
    },
    { nowMs: BASE_NOW - 20_000, skipAutoLinks: true },
  ).node;
  const dup = mesh.create(
    {
      fact: "团队代码规范要求全部接口都补充完整参数说明文档",
      category: "规范",
      temporalKind: "understanding",
      authority: "inferred",
    },
    { nowMs: BASE_NOW - 19_000, skipAutoLinks: true },
  ).node;
  const virgin = mesh.create(
    {
      fact: "冬天喜欢手冲浅烘咖啡",
      category: "偏好",
      temporalKind: "stable_preference",
      authority: "assistant",
    },
    { nowMs: BASE_NOW - 18_000, skipAutoLinks: true },
  ).node;

  for (let i = 0; i < 4; i += 1) mesh.recordFilteredRecall([dup.id], BASE_NOW - 10_000 + i * 100);
  for (let i = 0; i < 3; i += 1) mesh.recordUsefulHits([dup.id], BASE_NOW - 9_000 + i * 100);

  const consolidated = mesh.consolidate({ nowMs: BASE_NOW - 5_000 });
  assert.equal(consolidated.merged, 1);

  const afterSurvivor = mesh.get(survivor.id, BASE_NOW)!;
  const afterDup = mesh.get(dup.id, BASE_NOW)!;
  assert.equal(afterDup.validity, "historical");
  assert.equal(afterSurvivor.recallCount, 4, "consolidate() MUST merge duplicate recallCount into survivor");
  assert.equal(afterSurvivor.usefulCount, 3, "consolidate() MUST merge duplicate usefulCount into survivor");
  assert.equal(afterSurvivor.lastRecalledAt, BASE_NOW - 9_700);
  assert.equal(afterSurvivor.lastUsedAt, BASE_NOW - 8_800);

  // Active stats must exclude archived historical dup (ZERO double-counting!)
  const listedAfterCons = mesh.list({ nowMs: BASE_NOW });
  assert.equal(listedAfterCons.stats.totalNodes, 3);
  assert.equal(listedAfterCons.stats.activeNodes, 2);
  assert.equal(listedAfterCons.stats.totalRecalls, 4, "archived duplicate recalls must not double-count");
  assert.equal(listedAfterCons.stats.totalUseful, 3, "archived duplicate usefulCount must not double-count");
  assert.equal(listedAfterCons.stats.utilizationRatePct, 75);
  assert.equal(listedAfterCons.stats.usefulNodes, 1);
  assert.equal(listedAfterCons.stats.effectiveUtilizationPct, 50); // 1/2 active nodes
  assert.equal(listedAfterCons.stats.recalledNodes, 1);
  assert.equal(listedAfterCons.stats.recalledRatePct, 50); // 1/2 active nodes
  assert.equal(listedAfterCons.stats.highHitNodes, 1);
  assert.equal(listedAfterCons.stats.needsVerificationNodes, 0);
  assert.equal(listedAfterCons.stats.neverRecalledNodes, 1);
  assert.equal(
    listedAfterCons.stats.highHitNodes! +
      listedAfterCons.stats.needsVerificationNodes! +
      listedAfterCons.stats.neverRecalledNodes!,
    listedAfterCons.stats.activeNodes,
  );
  assert.deepEqual(
    mesh.list({ hitBucket: "never_recalled", nowMs: BASE_NOW }).nodes.map((n) => n.id),
    [virgin.id],
  );

  // 2. Direct useful hit with recallCount === 0 MUST remain strictly disjoint (ONLY high_hit, NOT never_recalled!)
  mesh.recordUsefulHits([virgin.id], BASE_NOW - 1_000);
  const directStats = mesh.stats(BASE_NOW);
  assert.equal(directStats.activeNodes, 2);
  assert.equal(directStats.highHitNodes, 2);
  assert.equal(directStats.needsVerificationNodes, 0);
  assert.equal(directStats.neverRecalledNodes, 0, "recall===0 && useful>0 must NOT be counted in neverRecalledNodes");
  assert.equal(mesh.list({ hitBucket: "never_recalled", nowMs: BASE_NOW }).nodes.length, 0);
  assert.equal(mesh.list({ hitBucket: "high_hit", nowMs: BASE_NOW }).nodes.length, 2);

  // 3. Verify 4-node scenario (3 archived historical + 1 active useful => 1/1 = 100%, NEVER 1/4!)
  const arch1 = mesh.create(
    { fact: "历史归档记录 1", category: "历史", authority: "assistant" },
    { nowMs: BASE_NOW - 15_000, skipAutoLinks: true },
  ).node;
  const arch2 = mesh.create(
    { fact: "历史归档记录 2", category: "历史", authority: "assistant" },
    { nowMs: BASE_NOW - 14_000, skipAutoLinks: true },
  ).node;
  mesh.update(arch1.id, { validity: "historical" }, { nowMs: BASE_NOW - 500 });
  mesh.update(arch2.id, { validity: "historical" }, { nowMs: BASE_NOW - 500 });
  mesh.update(virgin.id, { validity: "historical" }, { nowMs: BASE_NOW - 500 });
  // Now 1 active node (`survivor`) + 4 historical nodes (`dup`, `arch1`, `arch2`, `virgin`)
  const archStats = mesh.stats(BASE_NOW);
  assert.equal(archStats.totalNodes, 5);
  assert.equal(archStats.activeNodes, 1);
  assert.equal(archStats.usefulNodes, 1);
  assert.equal(archStats.effectiveUtilizationPct, 100);
  assert.equal(archStats.recalledNodes, 1);
  assert.equal(archStats.recalledRatePct, 100);
  assert.equal(archStats.highHitNodes, 1);
  assert.equal(archStats.needsVerificationNodes, 0);
  assert.equal(archStats.neverRecalledNodes, 0);
  assert.equal(archStats.unhitNodes, 0);
});

test("HITRATE-05: 200-round unconstrained seeded PBT (including recall===0 & useful>0 + historical mixes) verifies strict partition, filter parity & permutation-invariant sorting", () => {
  const rand = makePrng(PBT_SEED);
  const sortKeys: readonly AssistantMemorySortKey[] = [
    "default",
    "hit_rate_desc",
    "useful_desc",
    "recall_desc",
    "updated_desc",
  ];
  const validities = ["current", "needs_review", "disputed", "historical"] as const;

  for (let round = 0; round < PBT_ROUNDS; round += 1) {
    const count = Math.floor(rand() * 32);
    const nodes: AssistantMemoryNode[] = [];
    for (let i = 0; i < count; i += 1) {
      const recallCount = rand() < 0.3 ? 0 : Math.floor(rand() * 40);
      // Deliberately allow unconstrained recall===0 && useful>0 as well as useful>recall edge cases!
      const usefulCount = rand() < 0.25 ? 0 : Math.floor(rand() * (Math.max(recallCount, 5) + 1));
      const updatedAt = BASE_NOW - Math.floor(rand() * 1_000_000);
      nodes.push({
        id: `pbt-${round}-${String(i).padStart(2, "0")}`,
        fact: `fact ${i}`,
        tags: [],
        temporalKind: "stable_preference",
        authority: rand() < 0.5 ? "owner" : "assistant",
        validity: validities[Math.floor(rand() * validities.length)]!,
        confidence: Number(rand().toFixed(2)),
        sourceCount: 1 + Math.floor(rand() * 4),
        attention: Number(rand().toFixed(3)),
        tier: "warm",
        pinned: rand() < 0.2,
        version: 1,
        recallCount,
        usefulCount,
        ...(recallCount > 0 ? { lastRecalledAt: updatedAt } : {}),
        ...(usefulCount > 0 ? { lastUsedAt: updatedAt } : {}),
        createdAt: updatedAt - 10_000,
        updatedAt,
      });
    }

    const summary = computeMemoryMeshHitSummary(nodes);
    assert.equal(summary.totalNodes, count);
    assert.ok(Number.isFinite(summary.utilizationRatePct));
    assert.ok(summary.utilizationRatePct >= 0 && summary.utilizationRatePct <= ASSISTANT_MEMORY_HIT_RATE.percentScale);
    assert.equal(
      summary.highHitNodes + summary.needsVerificationNodes + summary.neverRecalledNodes,
      summary.activeNodes,
      `round ${round}: disjoint hit buckets must sum strictly to activeNodes even with recall===0 && useful>0`,
    );
    assert.equal(
      summary.usefulNodes + summary.unhitNodes,
      summary.activeNodes,
      `round ${round}: usefulNodes + unhitNodes must sum strictly to activeNodes`,
    );
    // Exact 1:1 parity between summary badge counters and filter predicates!
    assert.equal(nodes.filter((n) => matchesMemoryHitFilter(n, "high_hit")).length, summary.highHitNodes);
    assert.equal(nodes.filter((n) => matchesMemoryHitFilter(n, "needs_verification")).length, summary.needsVerificationNodes);
    assert.equal(nodes.filter((n) => matchesMemoryHitFilter(n, "never_recalled")).length, summary.neverRecalledNodes);
    assert.equal(nodes.filter((n) => matchesMemoryHitFilter(n, "unhit")).length, summary.unhitNodes);

    const expectedEffective =
      summary.activeNodes > 0 ? Number(((summary.usefulNodes * 100) / summary.activeNodes).toFixed(1)) : 0;
    const expectedRecalled =
      summary.activeNodes > 0 ? Number(((summary.recalledNodes * 100) / summary.activeNodes).toFixed(1)) : 0;
    assert.equal(summary.effectiveUtilizationPct, expectedEffective);
    assert.equal(summary.recalledRatePct, expectedRecalled);

    if (summary.totalRecalls === 0) {
      assert.equal(summary.utilizationRatePct, 0);
    } else {
      assert.equal(
        summary.utilizationRatePct,
        Math.min(100, Math.round((summary.totalUseful / summary.totalRecalls) * 100)),
      );
    }

    // Shuffle copy for permutation-invariance test across all 5 sort keys
    const shuffled = [...nodes];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = shuffled[i]!;
      shuffled[i] = shuffled[j]!;
      shuffled[j] = tmp;
    }

    for (const key of sortKeys) {
      const a = [...nodes].sort((x, y) => compareMemoryNodesBySort(x, y, key));
      const b = [...shuffled].sort((x, y) => compareMemoryNodesBySort(x, y, key));
      assert.deepEqual(
        a.map((n) => n.id),
        b.map((n) => n.id),
        `round ${round} sort=${key} must be 100% permutation-invariant`,
      );

      for (let i = 1; i < a.length; i += 1) {
        const prev = a[i - 1]!;
        const curr = a[i]!;
        if (key === "useful_desc") {
          assert.ok((prev.usefulCount ?? 0) >= (curr.usefulCount ?? 0));
        } else if (key === "recall_desc") {
          assert.ok(prev.recallCount >= curr.recallCount);
        } else if (key === "updated_desc") {
          assert.ok(prev.updatedAt >= curr.updatedAt);
        } else if (key === "hit_rate_desc") {
          const rPrev =
            computeMemoryNodeHitRatePct(prev) ??
            (normalizeMemoryHitCount(prev.usefulCount) > 0 ? ASSISTANT_MEMORY_HIT_RATE.percentScale : -1);
          const rCurr =
            computeMemoryNodeHitRatePct(curr) ??
            (normalizeMemoryHitCount(curr.usefulCount) > 0 ? ASSISTANT_MEMORY_HIT_RATE.percentScale : -1);
          assert.ok(rPrev >= rCurr);
        }
      }
    }
  }
});
