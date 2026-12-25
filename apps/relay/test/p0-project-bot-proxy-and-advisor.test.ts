/**
 * Permanent P0 Regression & Stress Suite (Track 8 — Chief Proxy × Project PM × Read-Only Advisor):
 * 1. 6-state SQLite WAL persistence across reopen & anti-storm guarantee (0 peer bot wakes).
 * 2. 60-second cross-project overview (`GET /v1/assistant/project-bots/overview`) with strictly `llmCalls === 0`.
 * 3. Strict `projectId` isolation: cross-project item read/reply/consult returns HTTP 403.
 * 4. `secretGrants` defaults strictly to `[]` and clears immediately to `[]` on project switch.
 * 5. 6-element alignment validation rejecting empty `outOfScope` and pseudo-confirmations (`随便`/`看着办`/`都行`/`你定`).
 * 6. Lossless `Hand-to-Bot` handover preserving full session message history verbatim.
 * 7. Chief Assistant thin proxy routing: 1-line routing receipt, 0 main LLM calls, 0 codebase ingestion.
 * 8. Read-only Advisor Engine: 0 write/exec/verdict tools, fixed 5-column table, 0 time estimates,
 *    0 auto-trigger on T0/T1, `attack_premise` cap 1 per item, <= 700 tokens, isolated Q&A.
 * 9. 200 concurrent WAL writes across multiple connections with 0 `SQLITE_BUSY` errors.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ADVISOR_READ_ONLY_BADGE_LABEL,
  ADVISOR_TABLE_COLUMNS,
  PROJECT_BOT_LIMITS,
  PROJECT_BOT_STATUS_VALUES,
  containsTimeEstimate,
  parseProjectProxyMarker,
  validateAdvisorRecommendationTable,
  validateProjectAlignmentSpec,
  type AdvisorRecommendationTable,
  type ProjectAlignmentSpec,
  type ProjectBotOverviewSnapshot,
  type ProjectBotRecord,
  type ProjectItemRecord,
} from "@herdr-pocket/protocol";
import {
  ADVISOR_CAPABILITIES,
  AdvisorReadOnlyError,
  MAX_AUTO_PREMISE_ATTACKS,
  assertAdvisorToolAllowed,
} from "../src/assistant/advisorEngine.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const FULL_ALIGNMENT: ProjectAlignmentSpec = {
  goal: "提供跨项目的只读状态总览与项目经理代理拍板",
  users: "同时维护多个仓库的研发负责人",
  happyPath: "主助理展示项目代理卡 -> 点击全采纳或请顾问对比 -> 原项目经理进入执行",
  constraints: "跨项目硬隔离，主助理上下文不吞单项目代码，顾问严格只读",
  acceptance: "60 秒总览 0 模型消耗，越权返回 403，顾问输出固定 5 列无工时估算",
  outOfScope: "不做自动合入生产分支，不做外部群自动发消息",
};

async function startLiveRelay() {
  const dir = mkdtempSync(join(tmpdir(), "hp-t8-relay-"));
  const dbPath = join(dir, "relay.db");
  let llmCalls = 0;
  let capturedToolsPerCall: number[] = [];

  const relay = new Relay({
    dbPath,
    adminToken: "track8-relay-test-admin-token-0123456789",
    log: () => {},
    releasePollIntervalMs: 0,
    assistantTiming: { promptEpoch: 0 },
    llm: async (req) => {
      llmCalls += 1;
      capturedToolsPerCall.push((req.tools ?? []).length);
      // Deliberately inject a forbidden time estimate to verify Advisor sanitizer scrubs it.
      return {
        model: "test-advisor-m",
        stopReason: "end_turn",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              rows: [
                {
                  option: "A. 渐进隔离方案",
                  pros: "改动小且可随时回滚，约 2 hours 即可验证",
                  cons: "需要保留旧路径过渡",
                  blastRadiusAndComplexity: "低影响面 / 低复杂度",
                  conditionalRecommendation: "若需稳妥推进且边界明确优先选 A",
                },
                {
                  option: "B. 全量重构方案",
                  pros: "一次性统一所有契约",
                  cons: "涉及多端联调，大约 3 天工作量",
                  blastRadiusAndComplexity: "中高影响面 / 中高复杂度",
                  conditionalRecommendation: "若属单向门架构变更优先选 B",
                },
              ],
              preferredOption: "A. 渐进隔离方案",
              plainLanguageSummary: "建议先选 A 稳妥落地，预计 1 天完成验证，仅作只读建议不改代码。",
            }),
          },
        ],
      };
    },
  });
  const relayPort = await relay.listen(0, "127.0.0.1");
  const viewer = relay.store.createDevice({ name: "TestViewer", kind: "viewer", platform: "mac" });
  const baseUrl = `http://127.0.0.1:${relayPort}`;

  async function api<T = Record<string, unknown>>(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${viewer.token}`,
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as T;
    return { status: res.status, data };
  }

  return {
    dir,
    dbPath,
    relay,
    api,
    getLlmCalls: () => llmCalls,
    resetLlmCalls: () => {
      llmCalls = 0;
      capturedToolsPerCall = [];
    },
    getCapturedToolsPerCall: () => [...capturedToolsPerCall],
    async close() {
      await relay.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    },
  };
}

test("Track 8 P0-1: 6-state SQLite WAL persistence across reopen, anti-storm 0 peer wakes, and 0-LLM overview", async () => {
  const ctx = await startLiveRelay();
  try {
    const createA = await ctx.api<{ bot: ProjectBotRecord }>("/v1/assistant/project-bots", {
      body: { projectId: "proj-alpha", name: "核心网关", repoPath: "/workspace/alpha", color: "#E11D48" },
    });
    assert.equal(createA.status, 201);
    assert.deepEqual(createA.data.bot.secretGrants, []);

    const createB = await ctx.api<{ bot: ProjectBotRecord }>("/v1/assistant/project-bots", {
      body: { projectId: "proj-beta", name: "桌面工作台", repoPath: "/workspace/beta", color: "#2563EB" },
    });
    assert.equal(createB.status, 201);

    // Seed one item in each of the 6 states across WAL
    for (const status of PROJECT_BOT_STATUS_VALUES) {
      const created = await ctx.api<{ item: ProjectItemRecord }>("/v1/assistant/project-bots/proj-alpha/items", {
        body: { title: `状态验证-${status}`, status, alignment: FULL_ALIGNMENT },
      });
      assert.equal(created.status, 201);
      assert.equal(created.data.item.status, status);
    }

    // Anti-storm: status transitions wake 0 peer bots
    assert.equal(ctx.relay.assistant.projectBots.store.getPeerWakeEventsEmitted(), 0);

    // 60s overview reads SQLite directly with strictly 0 LLM calls
    ctx.resetLlmCalls();
    const overviewRes = await ctx.api<ProjectBotOverviewSnapshot>("/v1/assistant/project-bots/overview", { method: "GET" });
    assert.equal(overviewRes.status, 200);
    assert.equal(overviewRes.data.llmCalls, 0);
    assert.equal(ctx.getLlmCalls(), 0, "overview endpoint MUST make strictly 0 LLM calls");
    assert.equal(ctx.relay.assistant.projectBots.getOverviewLlmCalls(), 0);
    assert.equal(overviewRes.data.totalProjects, 2);
    for (const status of PROJECT_BOT_STATUS_VALUES) {
      assert.equal(overviewRes.data.totals[status], 1);
    }

    // Reopen same WAL file directly to verify durability across restart
    const reopened = new ProjectBotStore(ctx.dbPath);
    try {
      const snap = reopened.getOverviewSnapshot();
      assert.equal(snap.llmCalls, 0);
      assert.equal(snap.totalProjects, 2);
      assert.equal(snap.totals.needs_you, 1);
      assert.equal(snap.totals.canceled, 1);
    } finally {
      reopened.close();
    }
  } finally {
    await ctx.close();
  }
});

test("Track 8 P0-2: strict projectId 403 isolation & immediate secretGrants wipe on project switch", async () => {
  const ctx = await startLiveRelay();
  try {
    await ctx.api("/v1/assistant/project-bots", {
      body: { projectId: "proj-one", name: "项目一", repoPath: "/workspace/one" },
    });
    await ctx.api("/v1/assistant/project-bots", {
      body: { projectId: "proj-two", name: "项目二", repoPath: "/workspace/two" },
    });

    // Grant temporary secret on proj-one
    const granted = await ctx.api<{ bot: ProjectBotRecord }>("/v1/assistant/project-bots/proj-one", {
      method: "PATCH",
      body: { secretGrants: ["DEPLOY_KEY", "NPM_TOKEN"] },
    });
    assert.equal(granted.status, 200);
    assert.deepEqual(granted.data.bot.secretGrants, ["DEPLOY_KEY", "NPM_TOKEN"]);

    // Switching active project to proj-two MUST immediately clear secretGrants to []
    const switched = await ctx.api<{ bot: ProjectBotRecord; activeProjectId: string }>("/v1/assistant/project-bots/proj-two", {
      method: "PATCH",
      body: { setActive: true },
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.data.activeProjectId, "proj-two");
    assert.deepEqual(switched.data.bot.secretGrants, []);

    const reloadedOne = await ctx.api<{ bot: ProjectBotRecord }>("/v1/assistant/project-bots/proj-one", { method: "GET" });
    assert.equal(reloadedOne.status, 200);
    assert.deepEqual(reloadedOne.data.bot.secretGrants, [], "switching projectId MUST wipe previous project's secretGrants to []");

    // Create item under proj-one and attempt cross-project read, reply, and advisor consult under proj-two -> MUST return 403
    const itemRes = await ctx.api<{ item: ProjectItemRecord }>("/v1/assistant/project-bots/proj-one/items", {
      body: { title: "机密重构票", alignment: FULL_ALIGNMENT },
    });
    const itemId = itemRes.data.item.itemId;

    const crossRead = await ctx.api(`/v1/assistant/project-bots/proj-two/items/${itemId}`, { method: "GET" });
    assert.equal(crossRead.status, 403);

    const crossReply = await ctx.api(`/v1/assistant/project-bots/proj-two/items/${itemId}/reply`, {
      body: { mode: "accept_all", alignment: FULL_ALIGNMENT },
    });
    assert.equal(crossReply.status, 403);

    const crossConsult = await ctx.api("/v1/assistant/project-bots/proj-two/advisor/consult", {
      body: { itemId, question: "越权读取其他项目事项", explicitUserAsk: true },
    });
    assert.equal(crossConsult.status, 403);
  } finally {
    await ctx.close();
  }
});

test("Track 8 P0-3: 6-element alignment validator rejects empty outOfScope & pseudo-confirmations, accepts full spec", async () => {
  // Protocol validator direct checks
  assert.equal(validateProjectAlignmentSpec({ ...FULL_ALIGNMENT, outOfScope: "" }).ok, false);
  for (const pseudo of ["随便", "看着办", "都行", "你定", "无所谓", "whatever", "up to you"]) {
    const check = validateProjectAlignmentSpec({ ...FULL_ALIGNMENT, outOfScope: pseudo });
    assert.equal(check.ok, false, `pseudo-confirmation "${pseudo}" must be rejected`);
    assert.ok(check.pseudoConfirmedFields.includes("outOfScope"));
  }

  const ctx = await startLiveRelay();
  try {
    await ctx.api("/v1/assistant/project-bots", {
      body: { projectId: "proj-align", name: "对齐测试仓", repoPath: "/workspace/align" },
    });
    const created = await ctx.api<{ item: ProjectItemRecord }>("/v1/assistant/project-bots/proj-align/items", {
      body: {
        title: "补齐对齐门禁",
        cardKind: "pm_alignment",
        alignment: { goal: FULL_ALIGNMENT.goal, users: FULL_ALIGNMENT.users },
      },
    });
    const itemId = created.data.item.itemId;

    // Missing outOfScope -> 400
    const missingOut = await ctx.api<{ error: { code: string; message: string } }>(
      `/v1/assistant/project-bots/proj-align/items/${itemId}/reply`,
      { body: { mode: "accept_all", alignment: { ...FULL_ALIGNMENT, outOfScope: "" } } },
    );
    assert.equal(missingOut.status, 400);
    assert.ok(missingOut.data.error.message.includes("不做范围"));

    // Pseudo-confirmation in reply text -> 400
    for (const phrase of ["随便", "看着办", "都行", "你定", "无所谓"]) {
      const bad = await ctx.api(`/v1/assistant/project-bots/proj-align/items/${itemId}/reply`, {
        body: { mode: "custom_reply", text: phrase, alignment: FULL_ALIGNMENT },
      });
      assert.equal(bad.status, 400, `reply "${phrase}" must fail with 400`);
    }

    // Complete 6-element spec -> 200 & transitions to working with 0 peer wakes
    const ok = await ctx.api<{ item: ProjectItemRecord; peerBotsWoken: number }>(
      `/v1/assistant/project-bots/proj-align/items/${itemId}/reply`,
      { body: { mode: "accept_all", text: "确认 6 要素边界无误", alignment: FULL_ALIGNMENT } },
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.data.item.status, "working");
    assert.equal(ok.data.peerBotsWoken, 0);
    assert.equal(ok.data.item.alignment.outOfScope, FULL_ALIGNMENT.outOfScope);
  } finally {
    await ctx.close();
  }
});

test("Track 8 P0-4: lossless Hand-to-Bot session handover & Chief Assistant thin proxy routing (0 main LLM calls)", async () => {
  const ctx = await startLiveRelay();
  try {
    await ctx.api("/v1/assistant/project-bots", {
      body: { projectId: "proj-core", name: "核心引擎", repoPath: "/workspace/core-engine" },
    });

    // Lossless handover retains every message verbatim
    const handoverMessages = [
      { id: "m1", role: "user" as const, text: "先排查 WebSocket 断连重连问题", ts: 1_700_000_001 },
      { id: "m2", role: "assistant" as const, text: "已定位到重连抖动边界条件，待确认不做范围", ts: 1_700_000_002 },
      { id: "m3", role: "system" as const, text: "会话快照包含 3 条关键上下文", ts: 1_700_000_003 },
    ];
    const hand = await ctx.api<{ item: ProjectItemRecord; preservedMessageCount: number }>(
      "/v1/assistant/project-bots/proj-core/hand-to-bot",
      {
        body: {
          sourceSessionKey: "sess:mac-dev:core-99",
          sourceAgentKey: "host1:core-agent",
          messages: handoverMessages,
          alignment: FULL_ALIGNMENT,
        },
      },
    );
    assert.equal(hand.status, 201);
    assert.equal(hand.data.preservedMessageCount, 3);
    assert.deepEqual(hand.data.item.handoverMessages, handoverMessages);
    assert.equal(hand.data.item.sourceSessionKey, "sess:mac-dev:core-99");

    // Chief Assistant thin proxy routing: single-project intent creates proxy card receipt with 0 main LLM calls
    ctx.resetLlmCalls();
    ctx.relay.assistant.say("项目:核心引擎 请帮我规划批量导出功能的边界与验收");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ctx.getLlmCalls(), 0, "single-project proxy routing must NOT invoke main assistant LLM");

    const thread = ctx.relay.assistant.state().items;
    const receipt = thread.find((it) => it.role === "assistant" && parseProjectProxyMarker(it.incidentKey));
    assert.ok(receipt, "expected concise 1-line routing receipt with pbproxy marker");
    assert.ok(!receipt.text.includes("\n"), "routing receipt must be a concise 1-line summary");
    const parsed = parseProjectProxyMarker(receipt.incidentKey);
    assert.equal(parsed?.projectId, "proj-core");
  } finally {
    await ctx.close();
  }
});

test("Track 8 P0-5: Read-only Advisor enforces 0 write/exec tools, fixed 5-col table, 0 time estimates, T0/T1 block & attack_premise cap 1", async () => {
  // Static & runtime capability guard
  assert.equal(ADVISOR_CAPABILITIES.readOnly, true);
  assert.equal(ADVISOR_CAPABILITIES.canWriteFiles, false);
  assert.equal(ADVISOR_CAPABILITIES.canExecuteCommands, false);
  assert.equal(ADVISOR_CAPABILITIES.canEditTickets, false);
  assert.equal(ADVISOR_CAPABILITIES.canApproveVerdicts, false);
  assert.equal(ADVISOR_CAPABILITIES.allowedTools.length, 0);
  for (const forbidden of ["write_file", "edit_file", "shell_exec", "send_to_agent", "approve_verdict", "merge_pr"]) {
    assert.throws(() => assertAdvisorToolAllowed(forbidden), AdvisorReadOnlyError);
  }

  const ctx = await startLiveRelay();
  try {
    await ctx.api("/v1/assistant/project-bots", {
      body: { projectId: "proj-adv", name: "风控中台", repoPath: "/workspace/risk", advisorEnabled: true },
    });
    const itemRes = await ctx.api<{ item: ProjectItemRecord }>("/v1/assistant/project-bots/proj-adv/items", {
      body: { title: "高风险状态迁移", sameErrorFailureCount: 2, reviewRounds: 3, alignment: FULL_ALIGNMENT },
    });
    const itemId = itemRes.data.item.itemId;
    const initialThreadLen = ctx.relay.assistant.state().items.length;

    // 1. T0 / T1 auto-trigger MUST be blocked (0 auto-trigger)
    for (const tier of ["T0", "T1"] as const) {
      const blocked = await ctx.api<{ blockedReason: string }>("/v1/assistant/project-bots/proj-adv/advisor/consult", {
        body: { itemId, trigger: "one_way_door", riskTier: tier, explicitUserAsk: false, question: "低风险尝试自动拉起" },
      });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.data.blockedReason, "t0_t1_no_auto_trigger");
    }

    // 2. PM trade-off consult returns validated 5-column table, 0 tools passed to LLM, 0 time estimates, isolated Q&A
    ctx.resetLlmCalls();
    const consult = await ctx.api<{ table: AdvisorRecommendationTable; isolated: boolean; readOnly: boolean; pollutedExecutionThread: boolean }>(
      "/v1/assistant/project-bots/proj-adv/advisor/consult",
      {
        body: {
          itemId,
          trigger: "pm_tradeoff",
          explicitUserAsk: true,
          question: "渐进隔离与全量重构如何选型",
          options: ["A. 渐进隔离方案", "B. 全量重构方案"],
        },
      },
    );
    assert.equal(consult.status, 200);
    assert.equal(consult.data.isolated, true);
    assert.equal(consult.data.readOnly, true);
    assert.equal(consult.data.pollutedExecutionThread, false);
    assert.deepEqual(consult.data.table.columns, ADVISOR_TABLE_COLUMNS);
    assert.equal(consult.data.table.badgeLabel, ADVISOR_READ_ONLY_BADGE_LABEL);
    assert.ok(consult.data.table.tokenEstimate <= PROJECT_BOT_LIMITS.maxAdvisorTokens);
    assert.equal(validateAdvisorRecommendationTable(consult.data.table).ok, true);
    assert.equal(containsTimeEstimate(JSON.stringify(consult.data.table)), false, "Advisor output MUST contain 0 hour/day time estimates");
    assert.deepEqual(ctx.getCapturedToolsPerCall(), [0], "Advisor LLM MUST be called with 0 tools");
    // Verify execution thread & item replies were NOT polluted
    assert.equal(ctx.relay.assistant.state().items.length, initialThreadLen);
    const reloadedItem = await ctx.api<{ item: ProjectItemRecord }>(`/v1/assistant/project-bots/proj-adv/items/${itemId}`, { method: "GET" });
    assert.equal(reloadedItem.data.item.replies.length, 0);

    // 3. `attack_premise` auto-trigger capped strictly at MAX_AUTO_PREMISE_ATTACKS = 1 per item
    assert.equal(MAX_AUTO_PREMISE_ATTACKS, 1);
    const firstPremise = await ctx.api<{ table: AdvisorRecommendationTable }>("/v1/assistant/project-bots/proj-adv/advisor/consult", {
      body: { itemId, trigger: "attack_premise", riskTier: "T2", explicitUserAsk: false, question: "同报错连败 2 次质疑前提" },
    });
    assert.equal(firstPremise.status, 200);
    assert.equal(firstPremise.data.table.premiseAttackCount, 1);

    const secondPremise = await ctx.api<{ blockedReason: string }>("/v1/assistant/project-bots/proj-adv/advisor/consult", {
      body: { itemId, trigger: "attack_premise", riskTier: "T2", explicitUserAsk: false, question: "第二次自动质疑必须拦截" },
    });
    assert.equal(secondPremise.status, 409);
    assert.equal(secondPremise.data.blockedReason, "premise_attack_cap_reached");
  } finally {
    await ctx.close();
  }
});

test("Track 8 P0-6: 200 concurrent WAL writes across multiple connections complete with 0 SQLITE_BUSY errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-t8-wal-stress-"));
  const dbPath = join(dir, "wal-stress.db");
  const writerA = new ProjectBotStore(dbPath);
  const writerB = new ProjectBotStore(dbPath);
  const writerC = new ProjectBotStore(dbPath);
  try {
    writerA.createBot({ projectId: "stress-proj", name: "高并发压测仓", repoPath: "/workspace/stress" });
    const writers = [writerA, writerB, writerC];
    const TOTAL_WRITES = 200;

    const results = await Promise.all(
      Array.from({ length: TOTAL_WRITES }, (_, idx) =>
        Promise.resolve().then(() => {
          const w = writers[idx % writers.length]!;
          return w.createItem("stress-proj", {
            title: `并发写入事项-${idx}`,
            status: PROJECT_BOT_STATUS_VALUES[idx % PROJECT_BOT_STATUS_VALUES.length],
            alignment: FULL_ALIGNMENT,
          });
        }),
      ),
    );
    assert.equal(results.length, TOTAL_WRITES);
    const items = writerA.listItems("stress-proj");
    assert.equal(items.length, TOTAL_WRITES);
  } finally {
    writerA.close();
    writerB.close();
    writerC.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("Track 8 P0-7: standalone Assistant construction wires projectBots cleanly with Store", () => {
  const store = new Store(":memory:");
  const asst = new Assistant({
    store,
    host: { devices: () => [], agents: () => [], call: async () => ({}) as never, toViewers: () => {}, log: () => {} },
  });
  try {
    const bot = asst.projectBots.createBot({ projectId: "standalone-p", name: "独立验证仓", repoPath: "/workspace/standalone" });
    assert.deepEqual(bot.secretGrants, []);
    assert.equal(asst.projectBots.getOverviewSnapshot().llmCalls, 0);
  } finally {
    asst.close();
    store.close();
  }
});
