import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { EventInput } from "../src/eventlog.ts";
import { Store } from "../src/store.ts";

const BASE_NOW = Date.parse("2026-12-17T03:00:00+08:00");

function makeFixture(t: TestContext, replyText = "好的，我按你的晨报习惯安排。") {
  const dir = mkdtempSync(join(process.cwd(), ".mem-precision-test-"));
  const dbPath = join(dir, "relay.db");
  const store = new Store(dbPath);
  const sealer = new Sealer(`${dbPath}.key`);
  let nowMs = BASE_NOW;
  const mesh = store.memoryMesh(sealer, { now: () => nowMs });
  const workspace = store.workspace(sealer);
  const events: EventInput[] = [];
  const assistant = new Assistant({
    store,
    workspace,
    memoryMesh: mesh,
    now: () => nowMs,
    promptEpoch: 0,
    host: {
      devices: () => [],
      agents: () => [],
      toViewers() {},
      log() {},
      call: async () => {
        throw new Error("unexpected RPC");
      },
      event(e) {
        events.push(e);
      },
    },
    llm: async () => ({
      model: "test",
      stopReason: "end_turn",
      content: [{ type: "text", text: replyText }],
    }),
  });
  t.after(() => {
    assistant.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    mesh,
    assistant,
    events,
    getNow: () => nowMs,
    setNow: (v: number) => {
      nowMs = v;
    },
  };
}

test("REGRESSION: stopword greetings ('你好') and single-CJK-char coincidences ('忙飞镖了' vs '飞书') do NOT inject noise or inflate recallCount", (t) => {
  const { mesh, assistant } = makeFixture(t);

  const feishuLog = mesh.create(
    {
      fact: "「伊吹工坊」飞书消息任务总结节点图：飞书消息总结已派出双线开发，暂时不用管",
      category: "伊吹工坊",
      temporalKind: "episodic",
      authority: "inferred",
      sources: [{ kind: "agent_turn", agentKey: "mac/a1", at: BASE_NOW - 3_600_000 }],
    },
    { nowMs: BASE_NOW - 3_600_000 },
  ).node;
  const taproomLog = mesh.create(
    {
      fact: "「酒吧」排查 ZJG-99 小程序跨店缓存隔离：本地修复已交协调人，真机验收还没做",
      category: "酒吧",
      temporalKind: "episodic",
      authority: "inferred",
      sources: [{ kind: "agent_turn", agentKey: "mac/a2", at: BASE_NOW - 3_600_000 }],
    },
    { nowMs: BASE_NOW - 3_600_000 },
  ).node;
  const morningPref = mesh.create(
    {
      fact: "希望每天定时刷推特和 linux.do 热帖，出一份晨报和一份晚报",
      category: "习惯",
      temporalKind: "stable_preference",
      authority: "assistant",
      pinned: true,
      sources: [{ kind: "chat", at: BASE_NOW - 7_200_000 }],
    },
    { nowMs: BASE_NOW - 7_200_000 },
  ).node;

  // 1. Stopword-only greeting "你好": must inject ONLY frozen core, 0 recalled hits, 0 recallCount on logs.
  const greetBlock = assistant["userMemoryPromptBlock"]("你好", true, "text");
  assert.match(greetBlock, /晨报和一份晚报/);
  assert.equal(greetBlock.includes("飞书消息任务总结"), false);
  assert.equal(greetBlock.includes("ZJG-99"), false);
  assert.equal(mesh.get(feishuLog.id, BASE_NOW)?.recallCount, 0);
  assert.equal(mesh.get(taproomLog.id, BASE_NOW)?.recallCount, 0);
  assert.equal(mesh.get(morningPref.id, BASE_NOW)?.recallCount, 1);

  // 2. Single-CJK-char coincidence ("忙飞镖了" shares only '飞' with "飞书"): must NOT match feishuLog!
  const dartBlock = assistant["userMemoryPromptBlock"]("忙飞镖了", true, "text");
  assert.equal(dartBlock.includes("飞书消息任务总结"), false);
  assert.equal(dartBlock.includes("ZJG-99"), false);
  assert.equal(mesh.get(feishuLog.id, BASE_NOW)?.recallCount, 0);
  assert.equal(mesh.get(taproomLog.id, BASE_NOW)?.recallCount, 0);

  // 3. Genuine topical query ("飞书消息总结进度"): multi-char bigram match MUST succeed cleanly!
  const topicalBlock = assistant["userMemoryPromptBlock"]("飞书消息总结进度怎么样了", true, "text");
  assert.match(topicalBlock, /飞书消息任务总结/);
  assert.equal(mesh.get(feishuLog.id, BASE_NOW)?.recallCount, 1);
  assert.equal(mesh.get(taproomLog.id, BASE_NOW)?.recallCount, 0);
});

test("captureAgentTurnMemories never dumps raw wake cards without explicit ---memory, and pruneStaleTransientNodes archives only stale agent logs", (t) => {
  const { mesh, assistant, getNow } = makeFixture(t);
  const now = getNow();

  const agent = {
    key: "mac/hc:a1",
    deviceId: "mac",
    localId: "a1",
    source: "hc" as const,
    isShell: false,
    harness: "codex" as const,
    title: "排查日志",
    status: "done" as const,
    space: "酒吧",
    cwd: "/tmp/repo",
    updatedAt: now,
  };
  const notice = {
    id: "n_1",
    ts: now,
    kind: "done" as const,
    agentKey: agent.key,
    title: "排查日志",
    body: "跑完了，暂时不用管",
  };

  // Routine wake with empty `memories: []` must create 0 long-term memories.
  assistant["captureAgentTurnMemories"](
    agent,
    notice,
    { verdict: "ok", say: "跑完了，暂时不用管", details: "普通收尾", memories: [] },
    "跑完测试",
  );
  assert.equal(mesh.list({ nowMs: now }).nodes.length, 0);

  // Seed 2 stale inferred agent_turn logs (>24h), 1 fresh agent_turn log (<24h), and 1 durable owner preference (>7d).
  const staleEp = mesh.create(
    {
      fact: "两天前某 Agent 汇报已完成首轮构建",
      temporalKind: "episodic",
      authority: "inferred",
      sources: [{ kind: "agent_turn", agentKey: "mac/old1", at: now - 48 * 3_600_000 }],
    },
    { nowMs: now - 48 * 3_600_000, skipAutoLinks: true },
  ).node;
  const staleState = mesh.create(
    {
      fact: "三十小时前构建状态快照",
      temporalKind: "current_state",
      authority: "inferred",
      sources: [{ kind: "agent_turn", agentKey: "mac/old2", at: now - 30 * 3_600_000 }],
    },
    { nowMs: now - 30 * 3_600_000, skipAutoLinks: true },
  ).node;
  const freshState = mesh.create(
    {
      fact: "两小时前正在推进的接口联调",
      temporalKind: "current_state",
      authority: "inferred",
      sources: [{ kind: "agent_turn", agentKey: "mac/fresh", at: now - 2 * 3_600_000 }],
    },
    { nowMs: now - 2 * 3_600_000, skipAutoLinks: true },
  ).node;
  const ownerPref = mesh.create(
    {
      fact: "正式版发版前必须等我确认，默认发测试版",
      temporalKind: "stable_preference",
      authority: "owner",
      pinned: true,
    },
    { nowMs: now - 10 * 86_400_000, skipAutoLinks: true },
  ).node;

  const statsBefore = mesh.stats(now);
  assert.equal(statsBefore.totalNodes, 4);
  assert.equal(statsBefore.durableNodes, 1);
  assert.equal(statsBefore.transientNodes, 3);
  assert.equal(statsBefore.neverRecalledNodes, 4);

  const pruned = mesh.pruneStaleTransientNodes({ nowMs: now });
  assert.equal(pruned.archived, 2);
  assert.equal(mesh.get(staleEp.id, now)?.validity, "historical");
  assert.equal(mesh.get(staleState.id, now)?.validity, "historical");
  assert.equal(mesh.get(freshState.id, now)?.validity, "current");
  assert.equal(mesh.get(ownerPref.id, now)?.validity, "current");
  assert.equal(pruned.stats.transientNodes, 1);
  assert.equal(pruned.stats.durableNodes, 1);

  // Archived historical node must not be auto-injected into prompt recall!
  const afterBlock = assistant["userMemoryPromptBlock"]("构建状态快照", true, "text");
  assert.equal(afterBlock.includes("三十小时前构建状态快照"), false);
});

test("emits real post-turn assistant.memory.utilization telemetry and sustains 500-node x 200-query precision stress", async (t) => {
  const { mesh, assistant, events } = makeFixture(t, "好的，我按你的手冲咖啡和晨报习惯每天定时提醒你。");
  const now = BASE_NOW;

  mesh.create(
    {
      fact: "每天早上喜欢喝深烘焙手冲咖啡，顺便看推特和 linux.do 晨报",
      category: "习惯",
      temporalKind: "stable_preference",
      authority: "owner",
      pinned: true,
    },
    { nowMs: now, skipAutoLinks: true },
  );

  const reply = await assistant.askFromChannel({
    channel: "飞书",
    senderLabel: "owner",
    text: "帮我确认明早手冲咖啡后的晨报安排",
  });
  assert.match(reply, /手冲咖啡/);

  const utilEv = events.find((e) => e.kind === "assistant.memory.utilization");
  assert.ok(utilEv, "expected assistant.memory.utilization event after assistant reply");
  assert.equal(utilEv.data?.injectedCount, 1);
  assert.equal(utilEv.data?.matchedInReplyCount, 1);
  assert.equal(utilEv.data?.utilizationRatePct, 100);

  // Stress test: populate 250 transient agent logs and fire 100 unrelated greetings/short queries.
  for (let i = 0; i < 250; i += 1) {
    mesh.create(
      {
        fact: `「项目${i % 10}」流水任务编号 T${i} 已交协调者处理，暂时不用管`,
        category: `项目${i % 10}`,
        temporalKind: "episodic",
        authority: "inferred",
        sources: [{ kind: "agent_turn", agentKey: `mac/stress-${i}`, at: now - i * 60_000 }],
      },
      { nowMs: now - i * 60_000, skipAutoLinks: true },
    );
  }
  const noiseQueries = ["你好", "嗯嗯", "好的", "忙飞镖了", "去吃饭吧", "谢谢"];
  for (let q = 0; q < 100; q += 1) {
    const block = assistant["userMemoryPromptBlock"](noiseQueries[q % noiseQueries.length]!, true, "text");
    assert.equal(block.includes("流水任务编号"), false, `noise leaked into prompt for query ${noiseQueries[q % noiseQueries.length]}`);
  }
  const finalStats = mesh.stats(now);
  assert.equal(finalStats.recalledNodes, 1, "only the pinned preference should have recallCount > 0 across 100 noise queries");
  assert.equal(finalStats.transientNodes, 250);
});
