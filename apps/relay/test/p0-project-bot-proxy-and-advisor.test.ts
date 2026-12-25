/**
 * Permanent P0 Regression & Red-Team Stress Suite (Track 8 — Chief Proxy × Project PM × Read-Only Advisor):
 * 1. 6-state SQLite WAL persistence across reopen & anti-storm guarantee (0 peer bot wakes).
 * 2. 60-second cross-project overview (`GET /v1/assistant/project-bots/overview`) with strictly `llmCalls === 0`.
 * 3. Strict `projectId` isolation: cross-project item read/reply/consult/body.projectId/itemId/sourceSessionKey -> HTTP 403.
 * 4. `secretGrants` defaults strictly to `[]` and clears immediately on explicit switch, `deleteBot`, and implicit `createBot`.
 * 5. Unbypassable 6-element alignment & pseudo-confirmation gate (blocks `validateAlignment: false`, all modes, particle variants, Chinese time estimates).
 * 6. Idempotent & lossless `Hand-to-Bot` handover (same-project merges without `接管：接管：`, cross-project returns 403).
 * 7. Chief Assistant thin proxy routing: 1-line routing receipt, 0 main LLM calls, 0 codebase ingestion.
 * 8. Read-only Advisor Engine: 0 write/exec/verdict tools, fixed 5-col table, 1..6 options <= 700 budget (never 500),
 *    0 Arabic/Chinese time estimates, T0/T1 auto-trigger 403 (incl. `pm_tradeoff`), atomic SQLite `attack_premise` cap 1 (2 concurrent -> 1×200 + 1×409).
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
  isPseudoConfirmationText,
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

async function startLiveRelay(opts: { llmDelayMs?: number } = {}) {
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
      if (opts.llmDelayMs) await new Promise((r) => setTimeout(r, opts.llmDelayMs));
      // Inject both English & Chinese time estimates to verify Advisor sanitizer scrubs ALL variants.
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
                  pros: "改动小且可随时回滚，约 2 hours 或半天即可验证",
                  cons: "需要保留旧路径过渡，数小时排查",
                  blastRadiusAndComplexity: "低影响面 / 低复杂度",
                  conditionalRecommendation: "若需稳妥推进且边界明确优先选 A",
                },
                {
                  option: "B. 全量重构方案",
                  pros: "一次性统一所有契约",
                  cons: "涉及多端联调，大约三天或一周工作量",
                  blastRadiusAndComplexity: "中高影响面 / 中高复杂度",
                  conditionalRecommendation: "若属单向门架构变更优先选 B",
                },
              ],
              preferredOption: "A. 渐进隔离方案",
              plainLanguageSummary: "建议先选 A 稳妥落地，预计两天完成验证，仅作只读建议不改代码。",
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

    for (const status of PROJECT_BOT_STATUS_VALUES) {
      const created = await ctx.api<{ item: ProjectItemRecord }>("/v1/assistant/project-bots/proj-alpha/items", {
        body: { title: `状态验证-${status}`, status, alignment: FULL_ALIGNMENT },
      });
      assert.equal(created.status, 201);
      assert.equal(created.data.item.status, status);
    }

    assert.equal(ctx.relay.assistant.projectBots.store.getPeerWakeEventsEmitted(), 0);

    ctx.resetLlmCalls();
    const overviewRes = await ctx.api<ProjectBotOverviewSnapshot>("/v1/assistant/project-bots/overview", { method: "GET" });
    assert.equal(overviewRes.status, 200);
    assert.equal(overviewRes.data.llmCalls, 0);
    assert.equal(ctx.getLlmCalls(), 0);
    assert.equal(overviewRes.data.totalProjects, 2);
    for (const status of PROJECT_BOT_STATUS_VALUES) assert.equal(overviewRes.data.totals[status], 1);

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

test("Track 8 P0-2: strict projectId 403 isolation, reserved 'overview' 400, body.projectId/itemId guards & secretGrants wipe", async () => {
  const ctx = await startLiveRelay();
  try {
    // Reserved projectId "overview" MUST be rejected with 400
    const reserved = await ctx.api<{ error: { message: string } }>("/v1/assistant/project-bots", {
      body: { projectId: "overview", name: "越界总览", repoPath: "/workspace/overview" },
    });
    assert.equal(reserved.status, 400);
    assert.ok(!reserved.data.error.message.includes("projectId"), "user-facing error must not expose raw projectId jargon");

    await ctx.api("/v1/assistant/project-bots", { body: { projectId: "proj-one", name: "项目一", repoPath: "/workspace/one" } });
    await ctx.api("/v1/assistant/project-bots", { body: { projectId: "proj-two", name: "项目二", repoPath: "/workspace/two" } });

    const granted = await ctx.api<{ bot: ProjectBotRecord }>("/v1/assistant/project-bots/proj-one", {
      method: "PATCH",
      body: { secretGrants: ["DEPLOY_KEY", "NPM_TOKEN"] },
    });
    assert.equal(granted.status, 200);
    assert.deepEqual(granted.data.bot.secretGrants, ["DEPLOY_KEY", "NPM_TOKEN"]);

    // Explicit switch wipes secretGrants to []
    const switched = await ctx.api<{ bot: ProjectBotRecord; activeProjectId: string }>("/v1/assistant/project-bots/proj-two", {
      method: "PATCH",
      body: { setActive: true },
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.data.activeProjectId, "proj-two");
    assert.deepEqual(switched.data.bot.secretGrants, []);
    const reloadedOne = await ctx.api<{ bot: ProjectBotRecord }>("/v1/assistant/project-bots/proj-one", { method: "GET" });
    assert.deepEqual(reloadedOne.data.bot.secretGrants, []);

    // Implicit deleteBot of active project ALSO wipes residual secretGrants on remaining projects
    await ctx.api("/v1/assistant/project-bots/proj-one", { method: "PATCH", body: { secretGrants: ["RESIDUAL_KEY"] } });
    await ctx.api("/v1/assistant/project-bots/proj-two", { method: "DELETE" });
    const afterDel = await ctx.api<{ bot: ProjectBotRecord }>("/v1/assistant/project-bots/proj-one", { method: "GET" });
    assert.deepEqual(afterDel.data.bot.secretGrants, [], "deleting active project must wipe residual secretGrants");

    // Re-create proj-two (implicitly becomes active since active was cleared) -> wipes proj-one grants
    await ctx.api("/v1/assistant/project-bots/proj-one", { method: "PATCH", body: { secretGrants: ["LEAK_TEST"] } });
    await ctx.api("/v1/assistant/project-bots", { body: { projectId: "proj-two", name: "项目二", repoPath: "/workspace/two" } });
    const afterCreate = await ctx.api<{ bot: ProjectBotRecord }>("/v1/assistant/project-bots/proj-one", { method: "GET" });
    assert.deepEqual(afterCreate.data.bot.secretGrants, [], "implicit active change in createBot must wipe other secretGrants");

    // body.projectId mismatch on ANY :projectId write route MUST return 403
    const mismatchPatch = await ctx.api("/v1/assistant/project-bots/proj-one", { method: "PATCH", body: { projectId: "proj-two", name: "篡改" } });
    assert.equal(mismatchPatch.status, 403);
    const mismatchCreate = await ctx.api("/v1/assistant/project-bots/proj-one/items", { body: { projectId: "proj-two", title: "越权建票" } });
    assert.equal(mismatchCreate.status, 403);

    // createItem itemId validation (400), same-project duplicate (409), cross-project duplicate (403) — NEVER 500
    const badId = await ctx.api("/v1/assistant/project-bots/proj-one/items", { body: { itemId: "../evil", title: "非法标识" } });
    assert.equal(badId.status, 400);

    const itemRes = await ctx.api<{ item: ProjectItemRecord }>("/v1/assistant/project-bots/proj-one/items", {
      body: { itemId: "pi_unique_01", title: "机密重构票", alignment: FULL_ALIGNMENT },
    });
    assert.equal(itemRes.status, 201);
    const sameDup = await ctx.api("/v1/assistant/project-bots/proj-one/items", {
      body: { itemId: "pi_unique_01", title: "同项目重复", alignment: FULL_ALIGNMENT },
    });
    assert.equal(sameDup.status, 409);
    const crossDup = await ctx.api("/v1/assistant/project-bots/proj-two/items", {
      body: { itemId: "pi_unique_01", title: "跨项目碰撞", alignment: FULL_ALIGNMENT },
    });
    assert.equal(crossDup.status, 403);

    // Cross-project read, reply, handover, advisor consult -> 403
    assert.equal((await ctx.api("/v1/assistant/project-bots/proj-two/items/pi_unique_01", { method: "GET" })).status, 403);
    assert.equal((await ctx.api("/v1/assistant/project-bots/proj-two/items/pi_unique_01/reply", { body: { mode: "accept_all", alignment: FULL_ALIGNMENT } })).status, 403);
    assert.equal((await ctx.api("/v1/assistant/project-bots/proj-one/items/pi_unique_01/reply", { body: { projectId: "proj-two", mode: "accept_all", alignment: FULL_ALIGNMENT } })).status, 403);
    assert.equal((await ctx.api("/v1/assistant/project-bots/proj-two/advisor/consult", { body: { itemId: "pi_unique_01", question: "越权读取", explicitUserAsk: true } })).status, 403);
    assert.equal((await ctx.api("/v1/assistant/project-bots/proj-one/advisor/consult", { body: { projectId: "proj-two", question: "越权体", explicitUserAsk: true } })).status, 403);
  } finally {
    await ctx.close();
  }
});

test("Track 8 P0-3: unbypassable 6-element alignment & Chinese particle pseudo-confirmation gate (all modes, zero validateAlignment bypass)", async () => {
  // Protocol validator checks including Chinese modal particle variants & Chinese numeral time estimates
  assert.equal(validateProjectAlignmentSpec({ ...FULL_ALIGNMENT, outOfScope: "" }).ok, false);
  assert.ok(!validateProjectAlignmentSpec({ ...FULL_ALIGNMENT, outOfScope: "" }).errorMessage?.includes("outOfScope"));
  for (const pseudo of ["随便", "随便吧", "看着办", "看着办吧", "都行", "都行吧", "你定", "你定吧", "无所谓", "随便你", "你说了算吧", "whatever", "up to you"]) {
    assert.equal(isPseudoConfirmationText(pseudo), true, `pseudo "${pseudo}" must be blocked`);
    assert.equal(validateProjectAlignmentSpec({ ...FULL_ALIGNMENT, outOfScope: pseudo }).ok, false);
  }
  for (const est of ["2 hours", "3 天", "两天", "三天", "半天", "一周", "数小时", "两个工作日", "几个月"]) {
    assert.equal(containsTimeEstimate(est), true, `time estimate "${est}" must be caught`);
  }
  assert.equal(containsTimeEstimate("60 秒零模型消耗，30 秒决策，2026年12月25日"), false);

  const ctx = await startLiveRelay();
  try {
    await ctx.api("/v1/assistant/project-bots", { body: { projectId: "proj-align", name: "对齐测试仓", repoPath: "/workspace/align" } });
    const created = await ctx.api<{ item: ProjectItemRecord }>("/v1/assistant/project-bots/proj-align/items", {
      body: { title: "补齐对齐门禁", cardKind: "pm_alignment", alignment: { goal: FULL_ALIGNMENT.goal } },
    });
    const itemId = created.data.item.itemId;

    // Red-team bypass attempts: `validateAlignment: false`, `mode: "system"`, `mode: "advisor_decision"` MUST ALL FAIL 400!
    for (const payload of [
      { validateAlignment: false, mode: "accept_all", alignment: { ...FULL_ALIGNMENT, outOfScope: "" } },
      { validateAlignment: false, mode: "system", alignment: { ...FULL_ALIGNMENT, outOfScope: "" } },
      { mode: "advisor_decision", alignment: { ...FULL_ALIGNMENT, outOfScope: "" } },
      { mode: "custom_reply", text: "随便吧", alignment: FULL_ALIGNMENT },
      { mode: "advisor_decision", text: "看着办吧", alignment: FULL_ALIGNMENT },
      { mode: "system", text: "都行吧", alignment: FULL_ALIGNMENT },
    ]) {
      const res = await ctx.api<{ error: { message: string } }>(
        `/v1/assistant/project-bots/proj-align/items/${itemId}/reply`,
        { body: payload },
      );
      assert.equal(res.status, 400, `bypass attempt ${JSON.stringify(payload)} must return 400`);
      assert.ok(!res.data.error.message.includes("outOfScope"), "error message must not expose raw English field name");
    }

    // Complete 6-element spec -> 200 & transitions to working
    const ok = await ctx.api<{ item: ProjectItemRecord; peerBotsWoken: number }>(
      `/v1/assistant/project-bots/proj-align/items/${itemId}/reply`,
      { body: { mode: "accept_all", text: "确认 6 要素边界无误", alignment: FULL_ALIGNMENT } },
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.data.item.status, "working");
    assert.equal(ok.data.peerBotsWoken, 0);
  } finally {
    await ctx.close();
  }
});

test("Track 8 P0-4: idempotent Hand-to-Bot (no 接管：接管：, cross-project 403) & Chief Assistant thin proxy routing", async () => {
  const ctx = await startLiveRelay();
  try {
    await ctx.api("/v1/assistant/project-bots", { body: { projectId: "proj-core", name: "核心引擎", repoPath: "/workspace/core-engine" } });
    await ctx.api("/v1/assistant/project-bots", { body: { projectId: "proj-other", name: "其他仓", repoPath: "/workspace/other" } });

    // Missing sourceSessionKey -> 400 with zero raw English jargon
    const badHand = await ctx.api<{ error: { message: string } }>("/v1/assistant/project-bots/proj-core/hand-to-bot", {
      body: { sourceSessionKey: "", messages: [{ id: "m0", role: "user", text: "test", ts: 1 }] },
    });
    assert.equal(badHand.status, 400);
    assert.ok(!badHand.data.error.message.includes("sourceSessionKey"));

    const handoverMessages = [
      { id: "m1", role: "user" as const, text: "先排查长连接重连问题", ts: 1_700_000_001 },
      { id: "m2", role: "assistant" as const, text: "已定位边界条件，待确认不做范围", ts: 1_700_000_002 },
    ];
    const hand1 = await ctx.api<{ item: ProjectItemRecord; preservedMessageCount: number; deduplicated: boolean }>(
      "/v1/assistant/project-bots/proj-core/hand-to-bot",
      { body: { title: "接管：接管：长连接排查", sourceSessionKey: "sess:mac-dev:core-99", messages: handoverMessages, alignment: FULL_ALIGNMENT } },
    );
    assert.equal(hand1.status, 201);
    assert.equal(hand1.data.deduplicated, false);
    assert.equal(hand1.data.preservedMessageCount, 2);
    assert.ok(!hand1.data.item.title.includes("接管：接管："), `title must not repeat prefix: ${hand1.data.item.title}`);
    assert.ok(!hand1.data.item.summary.includes("sess:mac-dev:core-99"), "summary must not expose raw session key");

    // Repeat handover on SAME project & SAME sourceSessionKey -> idempotent 200 merging new message, NOT creating duplicate ticket
    const hand2 = await ctx.api<{ item: ProjectItemRecord; preservedMessageCount: number; deduplicated: boolean }>(
      "/v1/assistant/project-bots/proj-core/hand-to-bot",
      {
        body: {
          title: hand1.data.item.title,
          sourceSessionKey: "sess:mac-dev:core-99",
          messages: [...handoverMessages, { id: "m3", role: "user", text: "补充压测日志", ts: 1_700_000_003 }],
        },
      },
    );
    assert.equal(hand2.status, 200);
    assert.equal(hand2.data.deduplicated, true);
    assert.equal(hand2.data.item.itemId, hand1.data.item.itemId, "repeat handover must reuse same itemId");
    assert.equal(hand2.data.preservedMessageCount, 3);
    assert.ok(!hand2.data.item.title.includes("接管：接管："));

    // Cross-project handover using SAME sourceSessionKey -> strictly 403
    const crossHand = await ctx.api("/v1/assistant/project-bots/proj-other/hand-to-bot", {
      body: { sourceSessionKey: "sess:mac-dev:core-99", messages: handoverMessages },
    });
    assert.equal(crossHand.status, 403);

    // Chief Assistant thin proxy routing -> 0 main LLM calls
    ctx.resetLlmCalls();
    ctx.relay.assistant.say("项目:核心引擎 请帮我规划批量导出功能的边界与验收");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ctx.getLlmCalls(), 0);
    const receipt = ctx.relay.assistant.state().items.find((it) => it.role === "assistant" && parseProjectProxyMarker(it.incidentKey));
    assert.ok(receipt && !receipt.text.includes("\n"));
    assert.equal(parseProjectProxyMarker(receipt.incidentKey)?.projectId, "proj-core");
  } finally {
    await ctx.close();
  }
});

test("Track 8 P0-5: Read-only Advisor 0 tools, 1..6 options <=700 budget (never 500), T0/T1 403 & concurrent attack_premise atomic cap 1", async () => {
  assert.equal(ADVISOR_CAPABILITIES.readOnly, true);
  assert.equal(ADVISOR_CAPABILITIES.allowedTools.length, 0);
  for (const forbidden of ["write_file", "edit_file", "shell_exec", "send_to_agent", "approve_verdict", "merge_pr"]) {
    assert.throws(() => assertAdvisorToolAllowed(forbidden), AdvisorReadOnlyError);
  }

  const ctx = await startLiveRelay({ llmDelayMs: 50 });
  try {
    await ctx.api("/v1/assistant/project-bots", { body: { projectId: "proj-adv", name: "风控中台", repoPath: "/workspace/risk", advisorEnabled: true } });
    const itemRes = await ctx.api<{ item: ProjectItemRecord }>("/v1/assistant/project-bots/proj-adv/items", {
      body: { title: "高风险状态迁移", sameErrorFailureCount: 2, reviewRounds: 3, alignment: FULL_ALIGNMENT },
    });
    const itemId = itemRes.data.item.itemId;
    const initialThreadLen = ctx.relay.assistant.state().items.length;

    // 1. T0/T1 auto-trigger MUST return 403 (INCLUDING `pm_tradeoff` when `explicitUserAsk` is omitted!)
    for (const tier of ["T0", "T1"] as const) {
      const blockedOneWay = await ctx.api<{ error: { message: string }; blockedReason: string }>("/v1/assistant/project-bots/proj-adv/advisor/consult", {
        body: { itemId, trigger: "one_way_door", riskTier: tier, explicitUserAsk: false, question: "低风险尝试自动拉起" },
      });
      assert.equal(blockedOneWay.status, 403);
      assert.equal(blockedOneWay.data.blockedReason, "t0_t1_no_auto_trigger");
      assert.ok(!blockedOneWay.data.error.message.includes("T0/T1"), "error must use plain Chinese without T0/T1 jargon");

      const blockedPmTradeoff = await ctx.api<{ blockedReason: string }>("/v1/assistant/project-bots/proj-adv/advisor/consult", {
        body: { itemId, trigger: "pm_tradeoff", riskTier: tier, question: "未显式点名禁止在低风险任务自动拉起" },
      });
      assert.equal(blockedPmTradeoff.status, 403, `pm_tradeoff without explicitUserAsk on ${tier} must be blocked with 403`);
      assert.equal(blockedPmTradeoff.data.blockedReason, "t0_t1_no_auto_trigger");
    }

    // 2. 1..6 options (maxAdvisorOptions = 6) with verbose Chinese + time-estimate bait NEVER 500, ALWAYS <= 700 budget & 5 columns
    const sixOptions = [
      "方案一：本地增量缓存与只读降级（两天可验）",
      "方案二：双写灰度迁移与契约统一（三天完成）",
      "方案三：独立旁路代理开关（半天切换）",
      "方案四：事件队列异步解耦（一周上线）",
      "方案五：分片只读快照加速（数小时定位）",
      "方案六：零停机蓝绿切流（两个工作日验证）",
    ];
    for (let n = 1; n <= PROJECT_BOT_LIMITS.maxAdvisorOptions; n += 1) {
      ctx.resetLlmCalls();
      const consult = await ctx.api<{ table: AdvisorRecommendationTable; isolated: boolean; readOnly: boolean; pollutedExecutionThread: boolean }>(
        "/v1/assistant/project-bots/proj-adv/advisor/consult",
        {
          body: {
            itemId,
            trigger: "pm_tradeoff",
            explicitUserAsk: true,
            question: `对比 ${n} 个备选架构方案的边界与风险`,
            options: sixOptions.slice(0, n),
          },
        },
      );
      assert.equal(consult.status, 200, `n=${n} options must return 200 (never 500)`);
      assert.equal(consult.data.isolated, true);
      assert.equal(consult.data.readOnly, true);
      assert.equal(consult.data.pollutedExecutionThread, false);
      assert.deepEqual(consult.data.table.columns, ADVISOR_TABLE_COLUMNS);
      assert.equal(consult.data.table.badgeLabel, ADVISOR_READ_ONLY_BADGE_LABEL);
      assert.ok(consult.data.table.tokenEstimate <= PROJECT_BOT_LIMITS.maxAdvisorTokens, `n=${n} tokenEstimate ${consult.data.table.tokenEstimate} > 700`);
      assert.equal(validateAdvisorRecommendationTable(consult.data.table).ok, true);
      assert.equal(containsTimeEstimate(JSON.stringify(consult.data.table)), false, `n=${n} must scrub all English/Chinese time estimates`);
      assert.deepEqual(ctx.getCapturedToolsPerCall(), [0]);
    }
    assert.equal(ctx.relay.assistant.state().items.length, initialThreadLen);

    // 3. Atomic SQLite TOCTOU protection: 2 concurrent `attack_premise` calls -> strictly 1×200 and 1×409!
    assert.equal(MAX_AUTO_PREMISE_ATTACKS, 1);
    const [r1, r2] = await Promise.all([
      ctx.api<{ table?: AdvisorRecommendationTable; blockedReason?: string }>("/v1/assistant/project-bots/proj-adv/advisor/consult", {
        body: { itemId, trigger: "attack_premise", riskTier: "T2", explicitUserAsk: false, question: "并发前提质疑 1" },
      }),
      ctx.api<{ table?: AdvisorRecommendationTable; blockedReason?: string }>("/v1/assistant/project-bots/proj-adv/advisor/consult", {
        body: { itemId, trigger: "attack_premise", riskTier: "T2", explicitUserAsk: false, question: "并发前提质疑 2" },
      }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], `2 concurrent attack_premise calls must yield strictly [200, 409], got ${JSON.stringify(statuses)}`);
    const winner = r1.status === 200 ? r1 : r2;
    const loser = r1.status === 409 ? r1 : r2;
    assert.equal(winner.data.table?.premiseAttackCount, 1);
    assert.equal(loser.data.blockedReason, "premise_attack_cap_reached");
    const finalItem = await ctx.api<{ item: ProjectItemRecord }>(`/v1/assistant/project-bots/proj-adv/items/${itemId}`, { method: "GET" });
    assert.equal(finalItem.data.item.premiseAttackCount, 1);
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
        Promise.resolve().then(() =>
          writers[idx % writers.length]!.createItem("stress-proj", {
            title: `并发写入事项-${idx}`,
            status: PROJECT_BOT_STATUS_VALUES[idx % PROJECT_BOT_STATUS_VALUES.length],
            alignment: FULL_ALIGNMENT,
          }),
        ),
      ),
    );
    assert.equal(results.length, TOTAL_WRITES);
    assert.equal(writerA.listItems("stress-proj").length, TOTAL_WRITES);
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
