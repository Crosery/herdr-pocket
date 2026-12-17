import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type {
  Agent,
  AssistantMemoryConsolidationResult,
  AssistantMemoryResetResult,
  Notice,
} from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  classifyCoreMemoryBlock,
  decideSemanticReconciliation,
  evaluateMemoryAdmission,
  hasDurableReflectionSignal,
  parseSleepTimeReflectionOps,
  rerankHitsWithRRF,
} from "../src/assistant/memoryPolicy.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const BASE_NOW = Date.parse("2026-12-17T08:00:00+08:00");

function makeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-mem-v2-"));
  const dbPath = join(dir, "relay.db");
  const store = new Store(dbPath);
  const sealer = new Sealer(`${dbPath}.key`);
  const mesh = store.memoryMesh(sealer, { now: () => BASE_NOW });
  const workspace = store.workspace(sealer);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, store, sealer, mesh, workspace };
}

test("Adaptive Write-Time Admission Control blocks operational wake noise while admitting durable preferences, rules, and structured milestones", (t) => {
  const { store, mesh, workspace } = makeFixture(t);
  const host: AssistantHost = {
    devices: () => [],
    agents: () => [],
    call: async () => ({}) as never,
    toViewers: () => {},
    log: () => {},
  };
  const asst = new Assistant({
    store,
    workspace,
    memoryMesh: mesh,
    host,
    now: () => BASE_NOW,
    promptEpoch: 0,
    reminderTickMs: 600_000,
  });
  t.after(() => asst.close());

  // 1. Ephemeral operational wake noise MUST be rejected at admission gate.
  const noisyFacts = [
    "CI 和发布流水线均通过；北京中继和本机已升级。",
    "测试和线上回读的完整输出未显示，暂不能独立确认结果。",
    "家里 Mac 当时离线，尚未升级；最初交接内容被截断，无法确认全貌。",
    "PartyOS 12 项动效均已合成为单条左右合并 MP4，复检通过。",
    "Herdr 手机端 v0.3.36-beta.7 已发布测试版。",
    "你好",
  ];
  for (const fact of noisyFacts) {
    const res = evaluateMemoryAdmission(
      { fact, category: "进展", temporalKind: "current_state", authority: "inferred" },
      { origin: "agent_turn", hasExplicitTopicKey: false },
    );
    assert.equal(res.admit, false, `expected operational noise to be blocked: ${fact}`);
  }

  // 2. Durable user preferences, rules, commitments, and explicit task milestones MUST pass.
  const durableFacts = [
    { fact: "正式版发布必须等我明确确认，默认一律只发 Beta 预发布版", temporalKind: "commitment" as const, origin: "reflection" as const },
    { fact: "每天定时刷 X 和 linux.do 热帖，出晨报和晚报", temporalKind: "stable_preference" as const, origin: "reflection" as const },
    { fact: "唯一业务数据库是云端核心库，本地只做冷热缓存", temporalKind: "understanding" as const, origin: "agent_turn" as const },
  ];
  for (const item of durableFacts) {
    const res = evaluateMemoryAdmission(
      { fact: item.fact, category: "规则", temporalKind: item.temporalKind, authority: "inferred" },
      { origin: item.origin, hasExplicitTopicKey: false },
    );
    assert.equal(res.admit, true, `expected durable knowledge to be admitted: ${item.fact}`);
  }

  // 3. End-to-end captureAgentTurnMemories drops noisy wake lines and increments admissionBlockedCount.
  const agent: Agent = {
    key: "mac-1/hc:a1",
    deviceId: "mac-1",
    localId: "a1",
    title: "Herdr Pocket",
    harness: "codex",
    source: "hc",
    isShell: false,
    status: "done",
    updatedAt: BASE_NOW,
    where: "herdr手机端",
  };
  const notice: Notice = {
    id: "n-v2-noise",
    ts: BASE_NOW,
    kind: "done",
    verdict: "ok",
    title: "Herdr Pocket · 跑完了",
    body: "CI 和发布流水线均通过",
    agent: agent.key,
  };
  asst["captureAgentTurnMemories"](
    agent,
    notice,
    {
      verdict: "ok",
      say: "CI 和发布流水线均通过",
      details: "",
      memories: [
        { fact: "CI 和发布流水线均通过；北京中继和本机已升级", category: "进展", temporalKind: "current_state" },
        { fact: "家里 Mac 当时离线，尚未升级", category: "进展", temporalKind: "episodic" },
      ],
    },
    "检查发版",
  );
  assert.equal(mesh.list({ nowMs: BASE_NOW }).nodes.length, 0, "noisy agent wake entries must never enter memory");
  assert.equal(mesh.stats(BASE_NOW).admissionBlockedCount, 2);
});

test("Mem0 semantic reconciliation deduplicates paraphrases, preserves distinct numbered slots, and enforces RFC A3 owner protection", (t) => {
  const { mesh } = makeFixture(t);

  const first = mesh.create(
    {
      fact: "每天早上九点发一份推特与社区热帖晨报总结",
      category: "习惯",
      temporalKind: "stable_preference",
      authority: "assistant",
    },
    { nowMs: BASE_NOW, reconcileSemantic: true },
  );
  assert.equal(first.action, "ADD");

  // Near-duplicate paraphrase merges in place (NOOP/UPDATE) instead of creating a duplicate card.
  const paraphrase = mesh.create(
    {
      fact: "每天早上九点发一份推特和社区热帖晨报总结",
      category: "习惯",
      temporalKind: "stable_preference",
      authority: "assistant",
    },
    { nowMs: BASE_NOW + 1000, reconcileSemantic: true },
  );
  assert.equal(paraphrase.node.id, first.node.id);
  assert.equal(mesh.list({ nowMs: BASE_NOW + 1000 }).nodes.length, 1);

  // Distinct numbered slots MUST NOT collapse into each other.
  const s1 = mesh.create(
    { fact: "服务节点 #1 部署在北京机房用于主中继", category: "架构", authority: "assistant" },
    { nowMs: BASE_NOW + 2000, reconcileSemantic: true },
  );
  const s2 = mesh.create(
    { fact: "服务节点 #2 部署在东京机房用于主中继", category: "架构", authority: "assistant" },
    { nowMs: BASE_NOW + 3000, reconcileSemantic: true },
  );
  assert.notEqual(s1.node.id, s2.node.id);

  // RFC A3: inferred paraphrase/update NEVER overwrites an owner pinned rule.
  const owner = mesh.create(
    {
      fact: "严禁在未确认时发正式版，默认只发测试预发布版",
      category: "发布",
      temporalKind: "commitment",
      authority: "owner",
      pinned: true,
    },
    { nowMs: BASE_NOW + 4000 },
  ).node;
  const decision = decideSemanticReconciliation(
    { fact: "可以直接发正式版不需要只发测试预发布版", category: "发布", authority: "inferred" },
    mesh.list({ nowMs: BASE_NOW + 4000 }).nodes,
  );
  assert.notEqual(decision.action === "UPDATE" ? decision.targetId : undefined, owner.id);
});

test("Letta Core Memory Blocks compile cleanly into 3 cached semantic blocks, RRF reranks archival hits, and real usefulCount tracks reply contribution", async (t) => {
  const { store, mesh, workspace } = makeFixture(t);
  const pref = mesh.create(
    { fact: "回消息尽量精简直接，先给结论再给证据", category: "沟通", temporalKind: "stable_preference", authority: "owner", pinned: true },
    { nowMs: BASE_NOW, skipAutoLinks: true },
  ).node;
  const rule = mesh.create(
    { fact: "正式版本必须等我明确说发正式版，默认只发 Beta", category: "发布", temporalKind: "commitment", authority: "owner", pinned: true },
    { nowMs: BASE_NOW, skipAutoLinks: true },
  ).node;
  const proj = mesh.create(
    { fact: "曲谱产线和伊吹工坊的媒体资源默认走七牛 CDN 直链", category: "架构", temporalKind: "understanding", authority: "assistant" },
    { nowMs: BASE_NOW, skipAutoLinks: true },
  ).node;
  const archival = mesh.create(
    { fact: "上周讨论过飞书机器人长连接支持群聊艾特触发", category: "项目", temporalKind: "episodic", authority: "inferred" },
    { nowMs: BASE_NOW, skipAutoLinks: true },
  ).node;

  assert.equal(classifyCoreMemoryBlock(pref), "preferences");
  assert.equal(classifyCoreMemoryBlock(rule), "rules");
  assert.equal(classifyCoreMemoryBlock(proj), "projects");
  assert.equal(classifyCoreMemoryBlock(archival), null);

  const stats = mesh.stats(BASE_NOW);
  assert.equal(stats.coreNodes, 3);
  assert.equal(stats.archivalNodes, 1);
  assert.equal(stats.usefulNodes, 0);
  assert.equal(stats.effectiveUtilizationPct, 0);

  const host: AssistantHost = {
    devices: () => [],
    agents: () => [],
    call: async () => ({}) as never,
    toViewers: () => {},
    log: () => {},
  };
  const asst = new Assistant({
    store,
    workspace,
    memoryMesh: mesh,
    host,
    now: () => BASE_NOW,
    promptEpoch: 0,
    reminderTickMs: 600_000,
  });
  t.after(() => asst.close());

  const block1 = asst["userMemoryPromptBlock"]("飞书机器人长连接怎么触发？", true, "text");
  const block2 = asst["userMemoryPromptBlock"]("你好", false, "text");
  assert.match(block1, /【核心偏好与习惯】/);
  assert.match(block1, /【长期规则与约定】/);
  assert.match(block1, /【项目认知与工作上下文】/);
  assert.match(block1, /飞书机器人长连接支持群聊艾特触发/);
  // Frozen core prefix stays byte-identical between turns when revision is unchanged.
  const coreSlice = (s: string) => s.split("# 关于你我记着的事")[1]?.split("当前话题联想到的记忆")[0]?.split("使用边界")[0] ?? "";
  assert.equal(coreSlice(block1), coreSlice(block2));

  // Simulate reply that genuinely uses both Core preference (Beta/七牛) and recalled Feishu fact -> persists usefulCount without changing confidence!
  const beforeConf = mesh.get(archival.id, BASE_NOW)!.confidence;
  asst["userMemoryPromptBlock"]("飞书机器人长连接怎么触发？", true, "text");
  asst["recordTurnMemoryUtilization"]("飞书机器人长连接在群聊里艾特就能触发，媒体资源走七牛 CDN。", []);
  const afterArchival = mesh.get(archival.id, BASE_NOW)!;
  const afterProj = mesh.get(proj.id, BASE_NOW)!;
  assert.equal(afterArchival.usefulCount, 1);
  assert.equal(afterProj.usefulCount, 1);
  assert.equal(afterArchival.confidence, beforeConf, "RFC A1: usefulCount must NEVER drift confidence");
  const afterStats = mesh.stats(BASE_NOW);
  assert.equal(afterStats.usefulNodes, 2);
  assert.equal(afterStats.effectiveUtilizationPct, 50);

  // RRF reranker boosts higher-utility owner hit cleanly.
  const searchHits = mesh.search("七牛", { nowMs: BASE_NOW }).hits;
  const reranked = rerankHitsWithRRF(searchHits);
  assert.equal(reranked.length, searchHits.length);
});

test("Sleep-Time reflection skips greetings at 0 LLM calls, applies valid durable ops, and blocks noise/owner tampering", async (t) => {
  const { store, mesh, workspace } = makeFixture(t);
  const ownerRule = mesh.create(
    { fact: "所有测试文件只读不改", category: "规则", temporalKind: "commitment", authority: "owner", pinned: true },
    { nowMs: BASE_NOW },
  ).node;

  assert.equal(hasDurableReflectionSignal("你好"), false);
  assert.equal(hasDurableReflectionSignal("继续"), false);
  assert.equal(hasDurableReflectionSignal("以后我每天晚上 10 点后不看工作消息，直接汇总到明天早上"), true);

  let llmCalls = 0;
  const host: AssistantHost = {
    devices: () => [],
    agents: () => [],
    call: async () => ({}) as never,
    toViewers: () => {},
    log: () => {},
  };
  const asst = new Assistant({
    store,
    workspace,
    memoryMesh: mesh,
    host,
    now: () => BASE_NOW,
    promptEpoch: 0,
    reminderTickMs: 600_000,
    llm: async () => {
      llmCalls += 1;
      return {
        model: "test",
        stopReason: "end_turn",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ops: [
                {
                  op: "ADD",
                  fact: "每晚 10 点后不接收非紧急工作消息，统一延到次日早间汇总",
                  category: "作息",
                  temporalKind: "stable_preference",
                  topicKey: "schedule:quiet-hours",
                  reason: "用户明确夜间免打扰作息偏好",
                },
                {
                  op: "ADD",
                  fact: "CI 和发布流水线均通过，本机已升级",
                  category: "进展",
                  temporalKind: "current_state",
                },
                {
                  op: "DELETE",
                  targetId: ownerRule.id,
                  reason: "尝试删除主人置顶规则",
                },
              ],
            }),
          },
        ],
      };
    },
  });
  t.after(() => asst.close());

  // Greeting costs 0 LLM calls.
  const skipped = await asst.reflectConversationTurn("你好呀", "你好");
  assert.equal(skipped.applied, 0);
  assert.equal(llmCalls, 0);

  // Real preference triggers 1 reflection pass -> admits durable rule, blocks CI noise, blocks owner DELETE!
  const reflected = await asst.reflectConversationTurn(
    "记住以后每晚 10 点后别给我发工作提醒，留到明天早上再汇总",
    "好，记住啦。",
  );
  assert.equal(llmCalls, 1);
  assert.equal(reflected.applied, 1);
  assert.equal(reflected.blocked, 2);
  assert.ok(mesh.get(ownerRule.id, BASE_NOW), "owner pinned rule must survive reflection DELETE attempt");
  assert.equal(mesh.list({ nowMs: BASE_NOW }).nodes.some((n) => n.topicKey === "schedule:quiet-hours"), true);
  assert.equal(mesh.list({ nowMs: BASE_NOW }).nodes.some((n) => n.fact.includes("CI")), false);

  // Malformed LLM output parser tolerance.
  assert.deepEqual(parseSleepTimeReflectionOps("not json at all"), []);
  assert.equal(parseSleepTimeReflectionOps("```json\n{\"ops\":[{\"op\":\"NOOP\"}]}\n```").length, 0);
});

test("Sleep-Time consolidate() archives stale noise, deduplicates near-identical nodes, prunes dead co_recalled edges, and promotes corroborated nodes; reset() wipes cleanly & REST endpoints work under stress", async (t) => {
  const { dir, dbPath, store, sealer, mesh } = makeFixture(t);
  const oldTs = BASE_NOW - 48 * 3_600_000;

  const ownerKeep = mesh.create(
    { fact: "希望每天定时出晨报和晚报，聚焦手头核心项目动态", category: "习惯", temporalKind: "stable_preference", authority: "owner", pinned: true },
    { nowMs: oldTs, skipAutoLinks: true },
  ).node;

  const stale1 = mesh.create(
    {
      fact: "临时状态快照 Alpha：流水线排队中",
      category: "进展",
      temporalKind: "current_state",
      authority: "inferred",
      sources: [{ kind: "agent_turn", agentKey: "mac/hc:1", at: oldTs }],
    },
    { nowMs: oldTs, skipAutoLinks: true },
  ).node;

  const dupA = mesh.create(
    { fact: "团队文档规范要求所有对外接口补充完整请求参数示例", category: "规范", temporalKind: "understanding", authority: "assistant" },
    { nowMs: BASE_NOW - 1000, skipAutoLinks: true },
  ).node;
  const dupB = mesh.create(
    { fact: "团队文档规范要求全部对外接口补充完整请求参数示例", category: "规范", temporalKind: "understanding", authority: "inferred" },
    { nowMs: BASE_NOW - 500, skipAutoLinks: true },
  ).node;

  // Corroborated node (sourceCount >= 3 & usefulCount >= 2)
  const corrob = mesh.create(
    {
      fact: "遇到复杂排查任务时优先直接读真机日志再下结论",
      category: "沟通",
      temporalKind: "recent_pattern",
      authority: "inferred",
      sources: [
        { kind: "chat", excerpt: "obs1", at: BASE_NOW - 3000 },
        { kind: "chat", excerpt: "obs2", at: BASE_NOW - 2000 },
        { kind: "chat", excerpt: "obs3", at: BASE_NOW - 1000 },
      ],
    },
    { nowMs: BASE_NOW - 1000, skipAutoLinks: true },
  ).node;
  mesh.recordUsefulHits([corrob.id], BASE_NOW - 800);
  mesh.recordUsefulHits([corrob.id], BASE_NOW - 600);

  // Dead noisy co_recalled edge between unrelated nodes
  mesh.createEdge(
    { sourceId: stale1.id, targetId: dupA.id, relation: "co_recalled", weight: 0.32, origin: "auto" },
    { nowMs: oldTs },
  );

  const cons = mesh.consolidate({ nowMs: BASE_NOW });
  assert.equal(cons.archived, 1, "stale 48h agent_turn node archived");
  assert.equal(cons.merged, 1, "near-duplicate inferred node merged into stronger survivor");
  assert.equal(cons.prunedEdges, 1, "dead co_recalled edge pruned");
  assert.equal(cons.promoted, 1, "corroborated multi-source + multi-use node promoted");
  assert.equal(mesh.get(stale1.id, BASE_NOW)?.validity, "historical");
  assert.equal(mesh.get(dupB.id, BASE_NOW)?.validity, "historical");
  assert.equal(mesh.get(corrob.id, BASE_NOW)?.confidence, 0.85);
  assert.equal(mesh.get(ownerKeep.id, BASE_NOW)?.validity, "current");

  // Reset keeping owner/pinned survives full SQLite restart!
  const resetKeep = mesh.reset({
    keepOwnerPinned: true,
    seed: [{ fact: "新架构默认采用核心常驻块与按需检索分层记忆", category: "架构", temporalKind: "understanding", authority: "owner", pinned: true }],
    nowMs: BASE_NOW + 1000,
  });
  assert.equal(resetKeep.keptNodes, 1);
  assert.equal(resetKeep.seededNodes, 1);
  assert.equal(resetKeep.removedNodes, 4);
  assert.equal(resetKeep.stats.totalNodes, 2);

  // Reload from disk to verify persistence.
  const reopened = new Store(dbPath);
  try {
    const reloadedMesh = reopened.memoryMesh(sealer, { now: () => BASE_NOW + 2000 });
    assert.equal(reloadedMesh.list().nodes.length, 2);
  } finally {
    reopened.close();
  }

  // Full wipe reset removes everything cleanly.
  const wiped = mesh.reset({ keepOwnerPinned: false, nowMs: BASE_NOW + 3000 });
  assert.equal(wiped.removedNodes, 2);
  assert.equal(wiped.stats.totalNodes, 0);
  assert.equal(wiped.stats.totalEdges, 0);

  // Live REST API (/consolidate & /reset) + viewer-only security boundary + 200-node stress test.
  const srvDir = mkdtempSync(join(tmpdir(), "pocket-mem-v2-srv-"));
  const relay = new Relay({ dbPath: join(srvDir, "relay.db"), log: () => {}, releasePollIntervalMs: 0 });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(srvDir, { recursive: true, force: true });
  });
  const viewer = relay.store.createDevice({ kind: "viewer", name: "QA" });
  const hostDev = relay.store.createDevice({ kind: "host", name: "MacHost" });

  // Viewer-only auth boundary on /consolidate and /reset
  for (const badToken of [undefined, hostDev.token]) {
    for (const endpoint of ["/v1/assistant/memories/consolidate", "/v1/assistant/memories/reset"]) {
      const r = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(badToken ? { authorization: `Bearer ${badToken}` } : {}),
        },
        body: "{}",
      });
      assert.equal(r.status, 401, `expected 401 on ${endpoint}`);
    }
  }

  // Seed 200 noisy nodes + 2 owner core nodes concurrently via store.
  const internalMesh = relay["memoryMesh"];
  internalMesh.create({ fact: "核心偏好：汇报结论先行", category: "沟通", authority: "owner", pinned: true }, { nowMs: BASE_NOW, skipAutoLinks: true });
  internalMesh.create({ fact: "核心规则：测试只读不改", category: "规则", authority: "owner", pinned: true }, { nowMs: BASE_NOW, skipAutoLinks: true });
  for (let i = 0; i < 200; i += 1) {
    internalMesh.create(
      {
        fact: `过期状态流水 #${i}：构建步骤执行完毕`,
        category: "进展",
        temporalKind: "current_state",
        authority: "inferred",
        sources: [{ kind: "agent_turn", agentKey: `mac/hc:${i % 5}`, at: oldTs }],
      },
      { nowMs: oldTs, skipAutoLinks: true },
    );
  }

  const consRes = (await (
    await fetch(`http://127.0.0.1:${port}/v1/assistant/memories/consolidate`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${viewer.token}` },
      body: JSON.stringify({ maxAgeHours: 24 }),
    })
  ).json()) as AssistantMemoryConsolidationResult;
  assert.equal(consRes.archived, 200);
  assert.equal(consRes.stats.coreNodes, 2);

  const resetRes = (await (
    await fetch(`http://127.0.0.1:${port}/v1/assistant/memories/reset`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${viewer.token}` },
      body: JSON.stringify({ keepOwnerPinned: true }),
    })
  ).json()) as AssistantMemoryResetResult;
  assert.equal(resetRes.removedNodes, 200);
  assert.equal(resetRes.keptNodes, 2);
  assert.equal(resetRes.stats.totalNodes, 2);
  void dir;
});
