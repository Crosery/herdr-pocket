import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import type {
  AssistantMemoryEdge,
  AssistantMemoryListResponse,
  AssistantMemoryNode,
  AssistantMemorySearchResponse,
  ServerFrame,
} from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { personaPrompt, systemPrompt } from "../src/assistant/prompts.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

function connectViewerWs(port: number, token: string): Promise<{ ws: WebSocket; frames: ServerFrame[] }> {
  return new Promise((resolve, reject) => {
    const frames: ServerFrame[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.on("message", (raw) => {
      try {
        frames.push(JSON.parse(raw.toString("utf8")) as ServerFrame);
      } catch {
        /* ignore */
      }
    });
    ws.once("open", () => resolve({ ws, frames }));
    ws.once("error", reject);
  });
}

test("Cloud SQLite MemoryMeshStore: legacy migration, AES-256-GCM sealing at rest, restart durability & cascade delete", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-mem-seal-0330-"));
  const dbPath = join(dir, "relay.db");
  const keyPath = `${dbPath}.key`;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const secretLegacyFact = "秘密偏好：周三深夜绝不打扰且暗号为ALPHA9942";
  const secretNewFact = "深度架构偏好：优先用零依赖纯Rust编译WASM模块BETA7718";
  const secretQuote = "原话摘录：GAMMA5531不要泄露在明文库里";

  // 1. Seed legacy plaintext setting before constructing MemoryMeshStore.
  const store1 = new Store(dbPath);
  const now = Date.parse("2026-12-15T10:00:00+08:00");
  store1.putSetting("assistant.userMemory", [
    { id: "legacy_m1", fact: secretLegacyFact, category: "作息", updatedAt: now - 3_600_000 },
  ]);

  const sealer1 = new Sealer(keyPath);
  const mesh1 = store1.memoryMesh(sealer1, { now: () => now });

  // Verify automatic one-time migration preserved id, fact, category, and cleared legacy setting.
  const migrated = mesh1.get("legacy_m1", now);
  assert.ok(migrated, "legacy setting row must be auto-migrated into assistant_memories");
  assert.equal(migrated.fact, secretLegacyFact);
  assert.equal(migrated.category, "作息");
  assert.equal(migrated.authority, "owner");
  assert.equal(store1.getSetting("assistant.userMemory"), undefined, "plaintext legacy setting must be removed after migration");

  // Create a second node + explicit link + evolution update.
  const created = mesh1.create(
    {
      fact: secretNewFact,
      category: "架构",
      tags: ["Rust", "WASM"],
      temporalKind: "stable_preference",
      authority: "owner",
      pinned: true,
      sourceQuote: secretQuote,
      linkTo: [{ targetId: "legacy_m1", relation: "supplement", reason: "同属工程习惯" }],
    },
    { nowMs: now },
  );
  assert.equal(created.node.pinned, true);
  assert.ok(created.edges.some((e) => e.targetId === "legacy_m1" && e.relation === "supplement"));

  const updated = mesh1.update(
    created.node.id,
    {
      fact: `${secretNewFact}（补充：严格零外部crate）`,
      evolutionReason: "用户进一步强调零依赖",
    },
    { nowMs: now + 60_000 },
  );
  assert.equal(updated.node.version, 2);
  assert.equal(updated.node.evolution?.length, 1);
  assert.equal(updated.node.evolution?.[0]?.previousFact, secretNewFact);

  // Checkpoint WAL and close DB so we can inspect raw SQLite file bytes directly.
  store1.close();
  const rawDbBytes = readFileSync(dbPath, "latin1");
  assert.equal(rawDbBytes.includes("ALPHA9942"), false, "raw SQLite bytes must NOT leak migrated plaintext fact");
  assert.equal(rawDbBytes.includes("BETA7718"), false, "raw SQLite bytes must NOT leak new plaintext fact");
  assert.equal(rawDbBytes.includes("GAMMA5531"), false, "raw SQLite bytes must NOT leak plaintext sourceQuote");

  // Reopen with same sealer key -> full durability across restart.
  const store2 = new Store(dbPath);
  const mesh2 = store2.memoryMesh(new Sealer(keyPath), { now: () => now + 120_000 });
  const reloaded = mesh2.get(created.node.id);
  assert.ok(reloaded);
  assert.equal(reloaded.version, 2);
  assert.equal(reloaded.evolution?.[0]?.previousFact, secretNewFact);
  assert.equal(mesh2.edgesForNode(created.node.id).length >= 1, true);

  // Cascade delete removes node AND all incident edges.
  mesh2.delete("legacy_m1");
  assert.equal(mesh2.get("legacy_m1"), null);
  assert.equal(
    mesh2.edgesForNode(created.node.id).some((e) => e.sourceId === "legacy_m1" || e.targetId === "legacy_m1"),
    false,
    "deleting node must cascade-delete all incident edges",
  );
  store2.close();
});

test("Epistemic invariants (dsh-bili-whale RFC A1-A5): 20x recall causes 0 confidence drift, Hebbian co-recall works, and contradictions protect owner/pinned nodes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-mem-epistemic-0330-"));
  const store = new Store(join(dir, "relay.db"));
  const now = Date.parse("2026-12-15T10:00:00+08:00");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const mesh = store.memoryMesh(new Sealer(null), { now: () => now });

  // Seed: inferred unpinned pattern, owner rule, and assistant pinned rule.
  const inferred = mesh.create(
    {
      fact: "周五下午晚回消息可能是在忙开会",
      category: "作息",
      tags: ["开会", "周五", "回复节奏"],
      temporalKind: "recent_pattern",
      authority: "inferred",
      confidence: 0.62,
      pinned: false,
    },
    { nowMs: now, skipAutoLinks: true },
  ).node;

  const coNode = mesh.create(
    {
      fact: "周五下午通常安排技术评审会议",
      category: "作息",
      tags: ["开会", "周五", "评审"],
      temporalKind: "recent_pattern",
      authority: "assistant",
      confidence: 0.74,
      pinned: false,
    },
    { nowMs: now, skipAutoLinks: true },
  ).node;

  const ownerRule = mesh.create(
    {
      fact: "晚上十一点后不急的事不要发提醒",
      category: "作息",
      tags: ["夜间", "提醒"],
      temporalKind: "stable_preference",
      authority: "owner",
      confidence: 0.96,
      pinned: false,
    },
    { nowMs: now, skipAutoLinks: true },
  ).node;

  const pinnedRule = mesh.create(
    {
      fact: "发版默认先发预发布测试版",
      category: "发布",
      tags: ["发版", "测试版"],
      temporalKind: "commitment",
      authority: "assistant",
      confidence: 0.85,
      pinned: true,
    },
    { nowMs: now, skipAutoLinks: true },
  ).node;

  const counterEvidence = mesh.create(
    {
      fact: "今天周五下午其实没开会只是在写代码",
      category: "作息",
      tags: ["周五"],
      temporalKind: "current_state",
      authority: "assistant",
      confidence: 0.8,
      pinned: false,
    },
    { nowMs: now, skipAutoLinks: true },
  ).node;

  // A1: Recall 20 times -> recallCount=20, lastRecalledAt updated, confidence & sourceCount strictly unchanged!
  for (let i = 0; i < 20; i += 1) {
    const res = mesh.search("周五下午开会", { nowMs: now + (i + 1) * 1000, recordRecall: true });
    assert.ok(res.hits.length >= 2, `recall iteration ${i + 1} must hit both Friday meeting nodes`);
  }
  const after20 = mesh.get(inferred.id, now + 25_000)!;
  assert.equal(after20.recallCount, 20);
  assert.equal(after20.lastRecalledAt, now + 20_000);
  assert.equal(after20.confidence, 0.62, "20x recall MUST NOT inflate epistemic confidence");
  assert.equal(after20.sourceCount, 1, "20x recall MUST NOT inflate independent sourceCount");

  // Hebbian co-activation strengthened a `co_recalled` edge between the two co-recalled nodes.
  const coEdge = mesh
    .edgesForNode(inferred.id)
    .find((e) => e.relation === "co_recalled" && (e.sourceId === coNode.id || e.targetId === coNode.id));
  assert.ok(coEdge, "co-recalled nodes must form a bounded Hebbian co_recalled edge");
  assert.ok(coEdge.weight > 0.32 && coEdge.weight <= 1.0, `Hebbian weight should grow cleanly, got ${coEdge.weight}`);

  // A3: Contradiction marks non-owner unpinned node `disputed`, NEVER deletes it.
  mesh.createEdge({
    sourceId: counterEvidence.id,
    targetId: inferred.id,
    relation: "contradict",
    origin: "assistant",
    reason: "用户明确说明今天没开会",
  });
  assert.equal(mesh.get(inferred.id)?.validity, "disputed", "non-owner unpinned target must be marked disputed");

  // A3: Contradiction targeting owner OR pinned node MUST NEVER silently revoke or dispute it!
  mesh.createEdge({
    sourceId: counterEvidence.id,
    targetId: ownerRule.id,
    relation: "contradict",
    origin: "assistant",
    reason: "尝试反驳主人规则",
  });
  mesh.createEdge({
    sourceId: counterEvidence.id,
    targetId: pinnedRule.id,
    relation: "contradict",
    origin: "assistant",
    reason: "尝试反驳置顶规则",
  });
  assert.equal(mesh.get(ownerRule.id)?.validity, "current", "authority=owner memory must NEVER be silently disputed");
  assert.equal(mesh.get(pinnedRule.id)?.validity, "current", "pinned=true memory must NEVER be silently disputed");
});

test("Viewer-only REST API (/v1/assistant/memories*), live WS broadcast, multi-hop search, and concurrent write/search stress", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-mem-rest-0330-"));
  const relay = new Relay({ dbPath: join(dir, "relay.db"), log: () => {}, releasePollIntervalMs: 0 });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const viewer = relay.store.createDevice({ kind: "viewer", name: "Desktop Viewer" });
  const host = relay.store.createDevice({ kind: "host", name: "Mac Host" });
  const { ws, frames } = await connectViewerWs(port, viewer.token);
  t.after(() => ws.close());

  const api = async (path: string, opts: { token?: string; method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers: {
        "content-type": "application/json",
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  };

  // 1. Security boundary: hosts and unauthenticated callers are strictly rejected on all memory endpoints.
  for (const token of [undefined, host.token]) {
    assert.equal((await api("/v1/assistant/memories", { token })).status, 401);
    assert.equal((await api("/v1/assistant/memories", { token, body: { fact: "hack" } })).status, 401);
    assert.equal((await api("/v1/assistant/memories/search", { token, body: { query: "hack" } })).status, 401);
    assert.equal((await api("/v1/assistant/memories/edges", { token, body: { sourceId: "a", targetId: "b" } })).status, 401);
  }

  // 2. Viewer creates 3 chained memories for 2-hop associative recall (A -- B -- C; query matches only A).
  const rA = await api("/v1/assistant/memories", {
    token: viewer.token,
    body: { fact: "项目代号青鸾使用Rust编写核心引擎", category: "项目", tags: ["青鸾", "Rust"], pinned: true },
  });
  assert.equal(rA.status, 200);
  const nodeA = rA.body.node as AssistantMemoryNode;

  const rB = await api("/v1/assistant/memories", {
    token: viewer.token,
    body: { fact: "边缘节点部署在新加坡数据中心", category: "运维", tags: ["新加坡", "边缘"], linkTo: [{ targetId: nodeA.id, relation: "related", weight: 0.9 }] },
  });
  assert.equal(rB.status, 200);
  const nodeB = rB.body.node as AssistantMemoryNode;

  const rC = await api("/v1/assistant/memories", {
    token: viewer.token,
    body: { fact: "值班联系人每周二早上九点核对告警清单", category: "协作", tags: ["值班", "周二"], linkTo: [{ targetId: nodeB.id, relation: "support", weight: 0.92 }] },
  });
  assert.equal(rC.status, 200);
  const nodeC = rC.body.node as AssistantMemoryNode;

  // Multi-hop search for "青鸾" surfaces direct hit A plus associative neighbors B/C via PPR.
  const searchRes = await api("/v1/assistant/memories/search", {
    token: viewer.token,
    body: { query: "青鸾", limit: 10 },
  });
  assert.equal(searchRes.status, 200);
  const searchBody = searchRes.body as AssistantMemorySearchResponse;
  assert.ok(searchBody.hits.some((h) => h.node.id === nodeA.id && h.hop === 0));
  assert.ok(searchBody.hits.some((h) => h.node.id === nodeB.id && h.hop >= 1), "1-hop associative neighbor must be recalled");
  assert.ok(searchBody.hits.some((h) => h.node.id === nodeC.id && h.hop >= 1), "2-hop associative neighbor must be recalled with 0 shared keywords");
  assert.equal(searchBody.stats.engine, "rust-wasm", "Cloud relay memory search must execute real Rust WASM engine");

  // PATCH updates fact & creates evolution history.
  const patchRes = await api(`/v1/assistant/memories/${encodeURIComponent(nodeA.id)}`, {
    token: viewer.token,
    method: "PATCH",
    body: { fact: "项目代号青鸾采用纯Rust零依赖WASM核心引擎", evolutionReason: "确认零依赖约束" },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.body.node.version, 2);
  assert.equal(patchRes.body.node.evolution.length, 1);

  // Explicit edge validation (self-loop -> 400, missing endpoint -> 404, valid create & delete -> 200).
  assert.equal((await api("/v1/assistant/memories/edges", { token: viewer.token, body: { sourceId: nodeA.id, targetId: nodeA.id } })).status, 400);
  assert.equal((await api("/v1/assistant/memories/edges", { token: viewer.token, body: { sourceId: nodeA.id, targetId: "missing_id" } })).status, 404);
  const edgeRes = await api("/v1/assistant/memories/edges", {
    token: viewer.token,
    body: { sourceId: nodeA.id, targetId: nodeC.id, relation: "supplement", reason: "关联值班表" },
  });
  assert.equal(edgeRes.status, 200);
  const createdEdge = edgeRes.body.edge as AssistantMemoryEdge;

  const delEdgeRes = await api(`/v1/assistant/memories/edges/${encodeURIComponent(createdEdge.id)}`, {
    token: viewer.token,
    method: "DELETE",
  });
  assert.equal(delEdgeRes.status, 200);
  assert.equal(delEdgeRes.body.removedId, createdEdge.id);

  // GET /v1/assistant includes live memorySummary.
  const asstState = await api("/v1/assistant", { token: viewer.token });
  assert.equal(asstState.status, 200);
  assert.equal(asstState.body.memorySummary.totalNodes, 3);
  assert.equal(asstState.body.memorySummary.pinnedCount, 1);
  assert.ok(asstState.body.memorySummary.revision >= 5);

  // GET /v1/assistant/memories with category + pinned filters.
  const filtered = await api(`/v1/assistant/memories?category=${encodeURIComponent("项目")}&pinned=true`, { token: viewer.token });
  assert.equal(filtered.status, 200);
  const listBody = filtered.body as AssistantMemoryListResponse;
  assert.equal(listBody.nodes.length, 1);
  assert.equal(listBody.nodes[0]!.id, nodeA.id);

  // DELETE node C and confirm cascade cleanup + WS assistant_memories broadcast.
  const delNode = await api(`/v1/assistant/memories/${encodeURIComponent(nodeC.id)}`, {
    token: viewer.token,
    method: "DELETE",
  });
  assert.equal(delNode.status, 200);
  await new Promise((r) => setTimeout(r, 30));
  const memFrames = frames.filter((f) => f.type === "assistant_memories");
  assert.ok(memFrames.length >= 5, `expected live assistant_memories WS frames, got ${memFrames.length}`);

  // 3. Concurrent write + search stress (30 parallel writes + 10 parallel searches -> 0 failures, exact total).
  const stressOps = [
    ...Array.from({ length: 30 }, (_, i) =>
      api("/v1/assistant/memories", {
        token: viewer.token,
        body: { fact: `并发压测记忆节点 #${i + 1} 关于分布式缓存与索引优化`, category: "压测", tags: ["压测", `批次${i % 5}`] },
      }),
    ),
    ...Array.from({ length: 10 }, (_, i) =>
      api("/v1/assistant/memories/search", {
        token: viewer.token,
        body: { query: i % 2 === 0 ? "青鸾" : "分布式缓存", limit: 8 },
      }),
    ),
  ];
  const stressResults = await Promise.all(stressOps);
  for (const r of stressResults) {
    assert.equal(r.status, 200, `concurrent op failed: ${JSON.stringify(r.body)}`);
  }
  const finalList = (await api("/v1/assistant/memories", { token: viewer.token })).body as AssistantMemoryListResponse;
  assert.equal(finalList.stats.totalNodes, 32, "2 surviving initial nodes + 30 concurrent nodes = 32");
});

test("Assistant tools (remember_about_user, recall_memories, link_memories) & bounded query-driven associative prompt injection", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-mem-asst-0330-"));
  const store = new Store(join(dir, "relay.db"));
  const mesh = store.memoryMesh(new Sealer(null));
  const now = Date.parse("2026-12-15T10:00:00+08:00");
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Seed 24 diverse memories + an evolved memory + a 1-hop associative bridge.
  for (let i = 0; i < 22; i += 1) {
    mesh.create(
      { fact: `日常记录 #${i + 1}：普通琐碎观察片段`, category: "日常", temporalKind: "episodic", authority: "inferred" },
      { nowMs: now - (i + 1) * 3_600_000, skipAutoLinks: true },
    );
  }
  const bridgeA = mesh.create(
    { fact: "星穹计划的后端使用Go与SQLite", category: "项目", tags: ["星穹"], temporalKind: "episodic", authority: "assistant" },
    { nowMs: now - 10_000, skipAutoLinks: true },
  ).node;
  const bridgeB = mesh.create(
    {
      fact: "部署流水线要求每次先跑灰度再切全量",
      category: "发布",
      tags: ["灰度"],
      temporalKind: "episodic",
      authority: "assistant",
      linkTo: [{ targetId: bridgeA.id, relation: "related", weight: 0.95 }],
    },
    { nowMs: now - 5_000, skipAutoLinks: true },
  ).node;
  mesh.update(bridgeB.id, { fact: "部署流水线要求灰度观察十分钟后再切全量", evolutionReason: "拉长灰度观察窗" }, { nowMs: now - 2_000 });

  const frames: ServerFrame[] = [];
  const llmReqs: LlmRequest[] = [];
  let step = 0;
  const host: AssistantHost = {
    agents: () => [],
    devices: () => [],
    call: async () => ({} as any),
    toViewers: (f) => frames.push(f),
    log: () => {},
  };
  const llm: Llm = async (req): Promise<LlmResult> => {
    llmReqs.push(req);
    step += 1;
    if (step === 1) {
      const toolNames = req.tools.map((x) => x.name);
      assert.ok(toolNames.includes("recall_memories"));
      assert.ok(toolNames.includes("link_memories"));
      return {
        model: "test",
        stopReason: "tool_use",
        content: [
          { type: "tool_use", id: "t1", name: "recall_memories", input: { query: "星穹计划" } },
          {
            type: "tool_use",
            id: "t2",
            name: "remember_about_user",
            input: {
              fact: "聊复杂技术方案时喜欢先听结论再看细节",
              category: "沟通",
              tags: ["沟通", "结论先行"],
              temporal_kind: "stable_preference",
              pinned: true,
              related_to: [bridgeA.id],
            },
          },
        ],
      };
    }
    if (step === 2) {
      const mems = mesh.list({ nowMs: now }).nodes;
      const newPref = mems.find((m) => m.fact.includes("先听结论"));
      assert.ok(newPref);
      return {
        model: "test",
        stopReason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "t3",
            name: "link_memories",
            input: { source_id: newPref.id, target_id: bridgeB.id, relation: "supplement", reason: "汇报灰度结论时先给摘要" },
          },
        ],
      };
    }
    return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "记好啦，星穹那边灰度观察十分钟再切全量。" }] };
  };

  const asst = new Assistant({ store, memoryMesh: mesh, host, llm, promptEpoch: 0, reminderTickMs: 600_000, now: () => now });
  t.after(() => asst.close());

  asst.say("星穹计划今天怎么推？", { id: "v1", name: "Mac" });
  await new Promise((r) => setTimeout(r, 30));
  while (asst.state().busy) await new Promise((r) => setTimeout(r, 10));

  // Verify bounded associative prompt injection surfaced bridgeA, 1-hop bridgeB with evolution echo, and epistemic boundary,
  // WITHOUT dumping all 22 episodic notes into the prompt!
  const firstSys = llmReqs[0]?.system ?? "";
  assert.match(firstSys, /星穹计划的后端使用Go与SQLite/);
  assert.match(firstSys, /曾觉得「部署流水线要求每次先跑灰度再切全量」→ 现在觉得「部署流水线要求灰度观察十分钟后再切全量」/);
  assert.match(firstSys, /当前你明确说的话优先于旧记忆和旧推断/);
  const injectedEpisodicCount = (firstSys.match(/日常记录 #/g) ?? []).length;
  assert.ok(injectedEpisodicCount < 22, `prompt injection must stay bounded (got ${injectedEpisodicCount}/22 episodic notes)`);

  // Tool results & WS broadcasts verified.
  assert.ok(frames.some((f) => f.type === "assistant_memories"));
  assert.ok(asst.state().memorySummary && asst.state().memorySummary!.totalNodes === 25);
});

test("Human-warmth prompts (base/text/persona/call) maintain natural rhythm, epistemic memory discipline, tool contracts, and brand hygiene", () => {
  const base = systemPrompt("小羊", "text", "");
  const call = systemPrompt("小羊", "call", "");
  const persona = personaPrompt("小羊");

  // Human warmth & relaxed chat rhythm lead base.md before ops manual.
  assert.ok(base.indexOf("松弛聊天") > 0 && base.indexOf("松弛聊天") < base.indexOf("# 帮我盯着电脑与 agent"));
  assert.match(base, /不来自机械堆砌/);
  assert.match(base, /当前我亲口说的话永远优先于旧记忆和旧推断/);
  assert.match(base, /remember_about_user/);
  assert.match(base, /recall_memories/);
  assert.match(base, /link_memories/);
  assert.match(base, /`quotas`/);
  assert.match(base, /`alerts`/);
  assert.match(call, /要说出口的话\n---\n备查/);
  assert.match(persona, /真正的人味来自记住我们聊过的事/);

  // Brand hygiene & zero emoji across all prompt texts.
  for (const p of [base, call, persona]) {
    assert.doesNotMatch(p, /\p{Extended_Pictographic}/u, "prompts must contain zero emoji");
    assert.doesNotMatch(p, /P2P|豆包|阿墨/i, "prompts must contain zero forbidden brand terms");
  }
});
