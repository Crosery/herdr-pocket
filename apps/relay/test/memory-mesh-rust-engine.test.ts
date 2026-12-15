import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import {
  MemoryMeshEngine,
  type MemoryMeshEdgeInput,
  type MemoryMeshNodeInput,
} from "../src/assistant/memoryMeshEngine.ts";

const BASE_NOW_MS = 1_797_000_000_000;
const FLOAT_EPS = 1e-9;

function makeNode(
  id: string,
  fact: string,
  overrides: Partial<MemoryMeshNodeInput> = {},
): MemoryMeshNodeInput {
  return {
    id,
    fact,
    summary: "",
    category: "",
    tags: [],
    temporalKind: "stable_preference",
    authority: "owner",
    validity: "current",
    confidence: 0.9,
    pinned: false,
    updatedAt: BASE_NOW_MS,
    ...overrides,
  };
}

function makeEdge(
  id: string,
  sourceId: string,
  targetId: string,
  relation: MemoryMeshEdgeInput["relation"] = "related",
  weight = 0.85,
): MemoryMeshEdgeInput {
  return { id, sourceId, targetId, relation, weight };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

describe("Rust Associative Memory Mesh Engine (WASM + TS Fallback)", () => {
  it("loads compiled Rust WASM binary with isolated per-instance graphs", () => {
    const engineA = new MemoryMeshEngine();
    const engineB = new MemoryMeshEngine();
    assert.equal(engineA.backend, "rust-wasm", "default engine must execute real compiled Rust WASM");
    assert.equal(engineB.backend, "rust-wasm");

    engineA.sync([makeNode("a1", "喜欢深烘焙耶加雪菲手冲咖啡")], []);
    engineB.sync([makeNode("b1", "周末计划去秦岭重装徒步")], []);

    const hitsA = engineA.search("手冲咖啡", { nowMs: BASE_NOW_MS });
    const hitsB = engineB.search("手冲咖啡", { nowMs: BASE_NOW_MS });
    assert.equal(hitsA.length, 1);
    assert.equal(hitsA[0]!.id, "a1");
    assert.equal(hitsB.length, 0, "separate MemoryMeshEngine instances must not share linear memory");
    assert.ok(engineA.indexBuildMs >= 0 && Number.isFinite(engineA.indexBuildMs));
    assert.ok(engineA.lastQueryMs >= 0 && Number.isFinite(engineA.lastQueryMs));
  });

  it("matches rust-wasm and ts-fallback differentially across CJK, English, synonyms, multi-hop, attention, and auto-links", () => {
    const nodes: MemoryMeshNodeInput[] = [
      makeNode("n1", "最近项目发版压力很大经常熬夜写代码", {
        category: "工作节奏",
        tags: ["发版", "Rust"],
        temporalKind: "recent_pattern",
        updatedAt: BASE_NOW_MS - 12 * 3_600_000,
      }),
      makeNode("n2", "医生提醒晚饭后少喝浓缩咖啡改喝温热大麦茶", {
        category: "健康饮食",
        tags: ["大麦茶"],
        temporalKind: "commitment",
        updatedAt: BASE_NOW_MS - 36 * 3_600_000,
      }),
      makeNode("n3", "书桌左边抽屉放着无糖洋甘菊花茶和眼罩", {
        category: "生活细节",
        tags: ["眼罩"],
        temporalKind: "episodic",
        updatedAt: BASE_NOW_MS - 72 * 3_600_000,
      }),
      makeNode("n4", "Prefer concise Chinese diffs without filler words or emoji", {
        category: "沟通风格",
        tags: ["style", "concise"],
        temporalKind: "stable_preference",
        pinned: true,
        updatedAt: BASE_NOW_MS - 40 * 86_400_000,
      }),
      makeNode("n5", "旧推断：周末通常睡到中午", {
        authority: "inferred",
        validity: "disputed",
        confidence: 0.4,
        temporalKind: "recent_pattern",
        updatedAt: BASE_NOW_MS - 2 * 86_400_000,
      }),
      makeNode("n6", "五天前临时胃不舒服", {
        temporalKind: "current_state",
        updatedAt: BASE_NOW_MS - 5 * 86_400_000,
      }),
    ];

    const edges: MemoryMeshEdgeInput[] = [
      makeEdge("e12", "n1", "n2", "related", 0.9),
      makeEdge("e23", "n2", "n3", "support", 0.92),
      makeEdge("e14", "n1", "n4", "supplement", 0.75),
      makeEdge("e15", "n1", "n5", "contradict", 0.6),
    ];

    const wasmEngine = new MemoryMeshEngine();
    const tsEngine = new MemoryMeshEngine({ forceFallback: true });
    assert.equal(wasmEngine.backend, "rust-wasm");
    assert.equal(tsEngine.backend, "ts-fallback");

    wasmEngine.sync(nodes, edges);
    tsEngine.sync(nodes, edges);

    // 1. Differential attention & tier equivalence.
    const wasmAttn = wasmEngine.computeAttention(BASE_NOW_MS);
    const tsAttn = tsEngine.computeAttention(BASE_NOW_MS);
    assert.equal(wasmAttn.size, tsAttn.size);
    for (const [id, wa] of wasmAttn) {
      const ta = tsAttn.get(id);
      assert.ok(ta, `missing node ${id} in ts-fallback`);
      assert.equal(wa.tier, ta.tier, `tier mismatch for ${id}`);
      assert.ok(
        Math.abs(wa.attention - ta.attention) < FLOAT_EPS,
        `attention mismatch for ${id}: wasm=${wa.attention} ts=${ta.attention}`,
      );
    }

    // 2. Differential search equivalence across CJK, English, synonym cluster ("insomnia" -> "熬夜"), empty, and disputed.
    const queries: Array<{ q: string; opts: Parameters<MemoryMeshEngine["search"]>[1] }> = [
      { q: "项目发版", opts: { nowMs: BASE_NOW_MS, limit: 10 } },
      { q: "insomnia tired", opts: { nowMs: BASE_NOW_MS, limit: 10 } },
      { q: "concise Chinese diffs", opts: { nowMs: BASE_NOW_MS, limit: 10 } },
      { q: "项目发版", opts: { nowMs: BASE_NOW_MS, limit: 10, includeDisputed: true, includeDormant: true } },
      { q: "", opts: { nowMs: BASE_NOW_MS, limit: 10 } },
    ];

    for (const { q, opts } of queries) {
      const wHits = wasmEngine.search(q, opts);
      const tHits = tsEngine.search(q, opts);
      assert.equal(wHits.length, tHits.length, `hit count mismatch for query "${q}"`);
      for (let i = 0; i < wHits.length; i += 1) {
        const w = wHits[i]!;
        const t = tHits[i]!;
        assert.equal(w.id, t.id, `rank ${i} id mismatch for "${q}"`);
        assert.equal(w.hop, t.hop, `rank ${i} hop mismatch for "${q}"`);
        assert.deepEqual(w.viaNodeIds, t.viaNodeIds, `rank ${i} viaNodeIds mismatch for "${q}"`);
        assert.deepEqual(w.viaEdgeIds, t.viaEdgeIds, `rank ${i} viaEdgeIds mismatch for "${q}"`);
        assert.deepEqual(w.matchedTerms, t.matchedTerms, `rank ${i} matchedTerms mismatch for "${q}"`);
        assert.ok(Math.abs(w.score - t.score) < FLOAT_EPS, `score mismatch: ${w.score} vs ${t.score}`);
        assert.ok(Math.abs(w.lexicalScore - t.lexicalScore) < FLOAT_EPS);
        assert.ok(Math.abs(w.graphScore - t.graphScore) < FLOAT_EPS);
        assert.ok(Math.abs(w.recencyScore - t.recencyScore) < FLOAT_EPS);
      }
    }

    // Verify synonym cluster hit: querying English "insomnia" finds Chinese "熬夜" node n1!
    const synHits = wasmEngine.search("insomnia", { nowMs: BASE_NOW_MS, limit: 5 });
    assert.ok(synHits.some((h) => h.id === "n1" && h.hop === 0));

    // 3. Differential auto-link suggestions.
    const candidate = makeNode("n_new", "最近发版前还是尽量少喝浓缩咖啡，早点休息", {
      tags: ["发版"],
    });
    const wLinks = wasmEngine.suggestAutoLinks(candidate, 4);
    const tLinks = tsEngine.suggestAutoLinks(candidate, 4);
    assert.ok(wLinks.length >= 2);
    assert.equal(wLinks.length, tLinks.length);
    for (let i = 0; i < wLinks.length; i += 1) {
      assert.equal(wLinks[i]!.targetId, tLinks[i]!.targetId);
      assert.equal(wLinks[i]!.relation, "related");
      assert.deepEqual(wLinks[i]!.sharedTerms, tLinks[i]!.sharedTerms);
      assert.ok(Math.abs(wLinks[i]!.weight - tLinks[i]!.weight) < FLOAT_EPS);
    }
  });

  it("performs 2-hop HippoRAG PPR associative leaps with zero direct keyword overlap", () => {
    const engine = new MemoryMeshEngine();
    assert.equal(engine.backend, "rust-wasm");
    engine.sync(
      [
        makeNode("seed", "下周去东京参加声学实验室研讨会"),
        makeNode("hop1", "羽田机场直达品川的新干线换乘攻略"),
        makeNode("hop2", "随身带降噪耳机和两插转换接头"),
        makeNode("hop3", "三跳之外的远节点不应出现在两跳召回里"),
      ],
      [
        makeEdge("e1", "seed", "hop1", "related", 0.9),
        makeEdge("e2", "hop1", "hop2", "support", 0.95),
        makeEdge("e3", "hop2", "hop3", "related", 0.9),
      ],
    );

    const hits = engine.search("声学实验室", { nowMs: BASE_NOW_MS, limit: 10 });
    const byId = new Map(hits.map((h) => [h.id, h]));

    assert.equal(byId.get("seed")?.hop, 0);
    assert.equal(byId.get("hop1")?.hop, 1);
    assert.equal(byId.get("hop1")?.lexicalScore, 0);
    assert.ok((byId.get("hop1")?.graphScore ?? 0) > 0);
    assert.deepEqual(byId.get("hop1")?.viaNodeIds, ["seed"]);
    assert.deepEqual(byId.get("hop1")?.viaEdgeIds, ["e1"]);

    assert.equal(byId.get("hop2")?.hop, 2);
    assert.equal(byId.get("hop2")?.lexicalScore, 0);
    assert.ok((byId.get("hop2")?.graphScore ?? 0) > 0);
    assert.deepEqual(byId.get("hop2")?.viaNodeIds, ["seed", "hop1"]);
    assert.deepEqual(byId.get("hop2")?.viaEdgeIds, ["e1", "e2"]);

    assert.equal(byId.get("hop3"), undefined, "3-hop node must not leak into 0..2 hop results");
  });

  it("survives adversarial cycles, star graphs, +/-1y clock skew, NaN weights, and malformed Unicode without error", () => {
    const engine = new MemoryMeshEngine();
    assert.equal(engine.backend, "rust-wasm");

    const nodes: MemoryMeshNodeInput[] = [
      makeNode("hub", "核心枢纽记忆\u0000\u0007\u001b 控制字符与\uD800孤立代理和🚀🔥表情", {
        confidence: Number.NaN,
        updatedAt: BASE_NOW_MS + 365 * 86_400_000, // +1y future skew
      }),
      makeNode("stale_pin", "长期核心规则绝不休眠", {
        temporalKind: "current_state",
        pinned: true,
        updatedAt: BASE_NOW_MS - 365 * 86_400_000, // -1y old
      }),
      makeNode("stale_dormant", "一年前的临时状态应进入休眠", {
        temporalKind: "current_state",
        pinned: false,
        updatedAt: BASE_NOW_MS - 365 * 86_400_000,
      }),
    ];
    const edges: MemoryMeshEdgeInput[] = [
      makeEdge("self_loop", "hub", "hub", "related", 1.0),
      makeEdge("ghost_edge", "hub", "nonexistent", "support", 0.9),
      makeEdge("nan_weight", "hub", "stale_pin", "related", Number.NaN),
      makeEdge("inf_weight", "hub", "stale_pin", "support", Number.POSITIVE_INFINITY),
      makeEdge("neg_weight", "hub", "stale_dormant", "related", -5),
    ];

    // Add 120-node star + ring cycle around `hub`.
    for (let i = 0; i < 120; i += 1) {
      const id = `spoke_${i}`;
      nodes.push(
        makeNode(id, `星形环路节点${i} 围绕枢纽展开联动`, {
          updatedAt: BASE_NOW_MS - (i % 48) * 3_600_000,
        }),
      );
      edges.push(makeEdge(`sh_${i}`, "hub", id, "related", 0.7));
      edges.push(makeEdge(`ring_${i}`, id, `spoke_${(i + 1) % 120}`, "co_recalled", 0.5));
    }

    engine.sync(nodes, edges);

    // Test +24h, -24h, +1y, -1y, and NaN clock skews.
    for (const skewedNow of [
      BASE_NOW_MS - 86_400_000,
      BASE_NOW_MS + 86_400_000,
      BASE_NOW_MS - 365 * 86_400_000,
      BASE_NOW_MS + 365 * 86_400_000,
      Number.NaN,
    ]) {
      const attn = engine.computeAttention(skewedNow);
      assert.equal(attn.size, nodes.length);
      for (const [id, st] of attn) {
        assert.ok(Number.isFinite(st.attention), `non-finite attention for ${id} at now=${skewedNow}`);
        assert.ok(st.attention >= 0 && st.attention <= 1, `out-of-range attention for ${id}: ${st.attention}`);
      }
      assert.equal(attn.get("stale_pin")?.tier, "hot", "pinned node must stay hot under any clock skew");
    }

    // Verify dormant filtering at BASE_NOW_MS.
    const attnNow = engine.computeAttention(BASE_NOW_MS);
    assert.equal(attnNow.get("stale_dormant")?.tier, "dormant");

    // Malformed query with control chars, lone surrogate, emojis, and 8 KiB noise must stay finite and fast.
    const hits = engine.search(`核心枢纽 \u0000\uD800🚀 ${"噪声词 ".repeat(400)}`, {
      nowMs: BASE_NOW_MS,
      limit: 15,
    });
    assert.ok(hits.length > 0 && hits.length <= 15);
    assert.equal(hits[0]!.id, "hub");
    assert.ok(hits.every((h) => Number.isFinite(h.score) && Number.isFinite(h.graphScore)));
    assert.ok(hits.every((h) => h.id !== "stale_dormant"), "dormant nodes excluded by default");
  });

  it("benchmarks 2,000 nodes + 12,000 edges (rust-wasm vs ts-fallback) with low Rust WASM P50/P99 latency", () => {
    const NODE_COUNT = 2_000;
    const EDGE_COUNT = 12_000;
    const QUERY_RUNS = 60;

    const topics = [
      "深度学习模型量化部署与显存优化",
      "周末北京奥森夜跑与半程马拉松训练",
      "家庭智能家居灯光自动化场景联动",
      "飞书日历排期同步与会议纪要整理",
      "手冲浅烘咖啡豆研磨度与萃取水温",
      "Rust零拷贝内存池与能耗中断调优",
      "古典吉他指弹编曲与和声进行练习",
      "高原重装徒步露营轻量化装备清单",
      "个人书房机械键盘轴体与降噪改造",
      "数据库事务隔离级别与索引覆盖优化",
    ];
    const nodes: MemoryMeshNodeInput[] = new Array(NODE_COUNT);
    for (let i = 0; i < NODE_COUNT; i += 1) {
      nodes[i] = makeNode(
        `mem_${i}`,
        `第${i}条云端记忆：${topics[i % topics.length]}，阶段标记${i % 41}，关联场景${i % 29}`,
        {
          category: `cat_${i % 10}`,
          tags: [`tag_${i % 25}`, `grp_${i % 13}`],
          temporalKind: (
            ["current_state", "recent_pattern", "commitment", "episodic", "stable_preference", "understanding"] as const
          )[i % 6]!,
          pinned: i % 100 === 0,
          updatedAt: BASE_NOW_MS - (i % 60) * 86_400_000,
        },
      );
    }
    const edges: MemoryMeshEdgeInput[] = new Array(EDGE_COUNT);
    const rels: readonly MemoryMeshEdgeInput["relation"][] = [
      "related",
      "support",
      "supplement",
      "co_recalled",
      "supersedes",
      "contradict",
    ];
    for (let i = 0; i < EDGE_COUNT; i += 1) {
      const src = i % NODE_COUNT;
      const dst = (src + 1 + Math.floor(i / NODE_COUNT) * 13) % NODE_COUNT;
      edges[i] = makeEdge(`edge_${i}`, `mem_${src}`, `mem_${dst}`, rels[i % rels.length]!, 0.4 + (i % 6) * 0.1);
    }

    const wasmEngine = new MemoryMeshEngine();
    const tsEngine = new MemoryMeshEngine({ forceFallback: true });
    assert.equal(wasmEngine.backend, "rust-wasm");
    assert.equal(tsEngine.backend, "ts-fallback");

    wasmEngine.sync(nodes, edges);
    tsEngine.sync(nodes, edges);

    const benchQueries = [
      "Rust 内存池 能耗调优",
      "奥森夜跑 马拉松训练",
      "咖啡豆 萃取水温",
      "数据库 事务隔离 索引",
      "飞书日历 会议纪要",
      "深度学习 显存优化",
    ];

    // Warm up JIT & WASM caches.
    for (const q of benchQueries) {
      const wh = wasmEngine.search(q, { nowMs: BASE_NOW_MS, limit: 12 });
      const th = tsEngine.search(q, { nowMs: BASE_NOW_MS, limit: 12 });
      assert.equal(wh.length, 12);
      assert.deepEqual(
        wh.map((h) => h.id),
        th.map((h) => h.id),
        `scale differential ranking mismatch on "${q}"`,
      );
    }

    const wasmLatencies: number[] = [];
    const tsLatencies: number[] = [];
    for (let i = 0; i < QUERY_RUNS; i += 1) {
      const q = benchQueries[i % benchQueries.length]!;
      const t0 = performance.now();
      wasmEngine.search(q, { nowMs: BASE_NOW_MS, limit: 12 });
      wasmLatencies.push(performance.now() - t0);

      const t1 = performance.now();
      tsEngine.search(q, { nowMs: BASE_NOW_MS, limit: 12 });
      tsLatencies.push(performance.now() - t1);
    }
    wasmLatencies.sort((a, b) => a - b);
    tsLatencies.sort((a, b) => a - b);

    const wasmP50 = percentile(wasmLatencies, 50);
    const wasmP99 = percentile(wasmLatencies, 99);
    const tsP50 = percentile(tsLatencies, 50);
    const tsP99 = percentile(tsLatencies, 99);

    console.info(
      `[memory-mesh bench 2000n/12000e] sync: rust-wasm=${wasmEngine.indexBuildMs.toFixed(2)}ms ts-fallback=${tsEngine.indexBuildMs.toFixed(2)}ms | ` +
        `query P50: rust-wasm=${wasmP50.toFixed(3)}ms ts-fallback=${tsP50.toFixed(3)}ms (${(tsP50 / Math.max(0.001, wasmP50)).toFixed(2)}x) | ` +
        `query P99: rust-wasm=${wasmP99.toFixed(3)}ms ts-fallback=${tsP99.toFixed(3)}ms`,
    );

    // Assert on median P50 (immune to single OS thread-preemption quanta under 45-way parallel
    // test runs) plus a CI-safe P99 ceiling for 2-vCPU shared runners.
    const CI_SAFE_P50_CEILING_MS = 20;
    const CI_SAFE_P99_CEILING_MS = 250;
    assert.ok(
      wasmP50 < CI_SAFE_P50_CEILING_MS,
      `rust-wasm P50=${wasmP50.toFixed(3)}ms exceeded ${CI_SAFE_P50_CEILING_MS}ms ceiling on 2000n/12000e`,
    );
    assert.ok(
      wasmP99 <= CI_SAFE_P99_CEILING_MS,
      `rust-wasm P99=${wasmP99.toFixed(3)}ms exceeded ${CI_SAFE_P99_CEILING_MS}ms CI ceiling on 2000n/12000e`,
    );
    assert.ok(
      wasmP50 <= tsP50,
      `expected rust-wasm P50 (${wasmP50.toFixed(3)}ms) <= ts-fallback P50 (${tsP50.toFixed(3)}ms)`,
    );
  });
});
