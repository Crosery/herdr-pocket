/**
 * Permanent P0 Relay Regression Suite (v0.3.46-beta.14 Track 5 — TICK-B14-HUMAN-DAILY-BRIEFING):
 * - Reproduces a 6-paragraph Markdown daily briefing with `**bold**` items 1..5 on a scheduled
 *   calendar task and verifies `notice.body` preserves ALL 5 items intact (zero silent drop!),
 *   `notice.details` is undefined, and `notice.collapsibleDetails` is empty (0 shredded
 *   `进展 / 详情 / 补充` rows).
 * - Verifies non-urgent, non-error calendar briefings receive calm non-red status (`"done"` / `"info"`,
 *   `urgent !== true`, `resolveNoticeVisualTone === "normal"`) even when the news copy itself
 *   quotes outage/500/quota-exhausted headlines, while urgent and error calendar tasks still receive
 *   red `"urgent"` status and blocked alerts still receive `"waiting"`.
 * - Verifies `formatCalendarBriefingNoticeBody` truncates >4000-char briefings cleanly on
 *   paragraph/line boundaries without leaving unbalanced `**` / `` ` `` / ```` ``` ```` delimiters,
 *   while `splitCalendarNoticeBodyAndDetails` preserves its legacy contract unchanged.
 * - Verifies `buildScheduledTaskPromptLines` (and live `tickCalendarTasks()` prompts) enforce
 *   human-colleague direct openers, anti-meta-excuse rules, topic purity (no unrelated quota
 *   padding as item #1), clean `NO_REPLY` quiet exits, and memory-hygiene guardrails.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  isActionableUnreadNotice,
  resolveNoticeVisualTone,
  type AssistantItem,
  type Notice,
  type WorkspaceTask,
} from "@herdr-pocket/protocol";
import {
  Assistant,
  CALENDAR_BRIEFING_FULL_BODY_MAX_CHARS,
  buildScheduledTaskPromptLines,
  formatCalendarBriefingNoticeBody,
  splitCalendarNoticeBodyAndDetails,
} from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmResult } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

function makeTempRelay() {
  const dir = mkdtempSync(join(tmpdir(), "hp-b14-daily-briefing-"));
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(null);
  const workspace = store.workspace(sealer);
  return { dir, store, sealer, workspace };
}

function makeRecurringBriefingTask(dueMs: number, overrides: Partial<WorkspaceTask> = {}): WorkspaceTask {
  return {
    id: "task-b14-daily-news",
    title: "早报：行业动态与社区热帖",
    goal: "整理过去 24 小时值得关注的技术发布与社区高赞讨论",
    dateKey: "2026-12-24",
    scheduledTime: "09:30",
    triggerAt: dueMs,
    triggerAssistant: true,
    status: "todo",
    priority: "p1",
    source: "manual",
    recurrence: { kind: "daily", times: ["09:30"] },
    createdAt: dueMs - 60_000,
    updatedAt: dueMs - 60_000,
    ...overrides,
  };
}

const SIX_PARAGRAPH_BRIEFING = [
  "今天技术社区值得直接看的 5 条新动态：",
  "",
  "1. **边缘推理引擎发布低显存量化更新**，8B 模型在笔记本上吞吐提升约 35%，详见 [发布说明](https://pocket.example.com/news/edge-quant)。",
  "",
  "2. **某云厂商公开昨晚生产 500 宕机复盘**，故障持续 22 分钟，根因为配置灰度回滚顺序反转，官方已补全双检护栏。",
  "",
  "3. **开源构建工具链新增远程缓存增量校验**，通过 `cache_digest_v2` 减少 CI 冷启动耗时约 40%。",
  "",
  "4. **社区热议开发者周额度耗尽后的多模型切流实践**，高赞方案是用本地小模型承接只读检索与摘要。",
  "",
  "5. **跨端 WebView 渲染管线修复深色模式闪烁问题**，已合入主分支并计划随下个小版本发布。",
].join("\n");

describe("P0 Track 5 Relay: Full Unshredded Markdown Calendar Briefings, Calm Status & Human Prompt", () => {
  test("6-paragraph Markdown daily briefing preserves all 5 items in notice.body with 0 shredded collapsibleDetails and calm non-red status", async (t) => {
    const { dir, store, workspace } = makeTempRelay();
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const dueMs = Date.parse("2026-12-24T09:30:00+08:00");
    workspace.upsertTask(makeRecurringBriefingTask(dueMs));

    const capturedPrompts: string[] = [];
    const notices: Notice[] = [];
    const llm: Llm = async (req): Promise<LlmResult> => {
      capturedPrompts.push(req.messages.map((m) => String(m.content)).join("\n"));
      return {
        model: "test-model",
        stopReason: "end_turn",
        content: [{ type: "text", text: SIX_PARAGRAPH_BRIEFING }],
      };
    };

    const asst = new Assistant({
      store,
      workspace,
      host: {
        devices: () => [],
        agents: () => [],
        call: async () => ({} as never),
        toViewers: () => {},
        log: () => {},
      },
      llm,
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => dueMs,
    });
    t.after(() => asst.close());
    asst.onNotice((n) => notices.push(n));

    const jobs = asst.tickCalendarTasks();
    assert.equal(jobs.length, 1);
    await Promise.all(jobs);

    // 1. All 5 items preserved verbatim inside notice.body — zero silent truncation, zero 3-row shredding!
    assert.equal(notices.length, 1);
    const briefing = notices[0]!;
    assert.equal(briefing.kind, "reminder");
    assert.equal(briefing.taskId, "task-b14-daily-news");
    assert.match(briefing.title, /^日历任务 · /);
    assert.equal(briefing.details, undefined, "full Markdown briefing must NOT spill into legacy details");
    assert.equal(
      briefing.collapsibleDetails?.length ?? 0,
      0,
      "full Markdown briefing must emit 0 shredded 进展/详情/补充 collapsibleDetails rows",
    );
    for (const marker of [
      "1. **边缘推理引擎发布低显存量化更新**",
      "2. **某云厂商公开昨晚生产 500 宕机复盘**",
      "3. **开源构建工具链新增远程缓存增量校验**",
      "4. **社区热议开发者周额度耗尽后的多模型切流实践**",
      "5. **跨端 WebView 渲染管线修复深色模式闪烁问题**",
      "`cache_digest_v2`",
      "[发布说明](https://pocket.example.com/news/edge-quant)",
    ]) {
      assert.ok(briefing.body.includes(marker), `notice.body must preserve "${marker}" intact`);
    }

    // 2. Calm status despite outage/500/quota keywords inside news copy — NOT scary red urgent!
    assert.notEqual(briefing.urgent, true, "routine daily briefing must NOT be escalated to urgent");
    assert.equal(briefing.triageTier, 1);
    assert.equal(resolveNoticeVisualTone(briefing), "normal");
    const taskAnchor = briefing.anchors?.find((a) => a.targetKind === "task");
    assert.ok(taskAnchor, "briefing must keep clickable task anchor");
    assert.ok(
      taskAnchor.status === "done" || taskAnchor.status === "info",
      `routine calendar briefing anchor status must be calm (done/info), got ${taskAnchor.status}`,
    );

    // Unread badge contract remains intact for actionable Tier-1 reminder notices
    const threadItem = asst.state().items.find((i): i is AssistantItem => i.role === "notice" && i.notice?.id === briefing.id);
    assert.ok(threadItem);
    assert.equal(isActionableUnreadNotice(threadItem), true);

    // 3. Scheduled prompt contains human-briefing, anti-meta-excuse, topic-purity, NO_REPLY & memory rules
    assert.equal(capturedPrompts.length, 1);
    const livePrompt = capturedPrompts[0]!;
    assert.match(livePrompt, /\[日历定时任务触发\]/);
    assert.match(livePrompt, /同事.*简报|开篇直奔/);
    assert.match(livePrompt, /先说结论，这轮没有刷出|辩解式套话|机械自我播报/);
    assert.match(livePrompt, /聚焦本任务的主题|无关的系统额度提醒/);
    assert.match(livePrompt, /NO_REPLY/);
    assert.match(livePrompt, /进展：\/详情：\/补充：/);
  });

  test("urgent, error, and blocked calendar notices still receive prominent urgent/waiting status while routine emit() stays calm", async (t) => {
    const { dir, store, workspace } = makeTempRelay();
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const dueMs = Date.parse("2026-12-24T10:00:00+08:00");
    workspace.upsertTask(
      makeRecurringBriefingTask(dueMs, {
        id: "task-b14-failing",
        title: "早报：拉取异常场景",
        recurrence: undefined,
      }),
    );

    const notices: Notice[] = [];
    const asst = new Assistant({
      store,
      workspace,
      host: {
        devices: () => [],
        agents: () => [],
        call: async () => ({} as never),
        toViewers: () => {},
        log: () => {},
      },
      llm: async () => {
        throw new Error("upstream timeout");
      },
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => dueMs,
    });
    t.after(() => asst.close());
    asst.onNotice((n) => notices.push(n));

    await Promise.all(asst.tickCalendarTasks());
    assert.equal(notices.length, 1);
    const errNotice = notices[0]!;
    assert.match(errNotice.title, /日历任务出错/);
    assert.equal(errNotice.verdict, "failed");
    assert.equal(errNotice.anchors?.find((a) => a.targetKind === "task")?.status, "urgent");
    assert.equal(resolveNoticeVisualTone(errNotice), "urgent");

    const emitFn = (asst as unknown as {
      emit: (n: Omit<Notice, "id" | "ts">) => Promise<Notice>;
    }).emit.bind(asst);

    // Explicit urgent calendar alert stays urgent
    const urgentNotice = await emitFn({
      kind: "reminder",
      taskId: "task-urgent-deadline",
      urgent: true,
      title: "日历任务 · 紧急截止提醒",
      body: "生产证书将在 30 分钟后到期，需要立刻确认续期。",
      dedupKey: "b14:urgent-cal",
    });
    assert.equal(urgentNotice.urgent, true);
    assert.equal(urgentNotice.anchors?.find((a) => a.targetKind === "task")?.status, "urgent");
    assert.equal(resolveNoticeVisualTone(urgentNotice), "urgent");

    // Routine calendar notice emitted directly without explicit triageTier stays calm even with outage keywords
    const directRoutine = await emitFn({
      kind: "reminder",
      taskId: "task-direct-briefing",
      title: "日历任务 · 社区热点汇总",
      body: "1. **某云服务昨晚 500 宕机复盘引发关注**\n\n2. **周额度耗尽后的切流经验总结**",
      dedupKey: "b14:direct-routine",
    });
    assert.notEqual(directRoutine.urgent, true);
    assert.equal(directRoutine.anchors?.find((a) => a.targetKind === "task")?.status, "info");
    assert.equal(resolveNoticeVisualTone(directRoutine), "normal");

    // QA P1-1: healthy calendar task whose user title mentions "失败"/"出错" stays calm (never false red alert)
    const healthyFailureTopic = await emitFn({
      kind: "reminder",
      taskId: "task-build-failure-audit",
      verdict: "ok",
      triageTier: 1,
      title: "日历任务 · 每日排查构建失败日志",
      body: "今天全量构建零失败，所有流水线绿灯。",
      dedupKey: "b14:healthy-failure-title",
    });
    assert.notEqual(healthyFailureTopic.urgent, true, "healthy verdict='ok' task mentioning '失败' in title must stay calm");
    assert.equal(healthyFailureTopic.anchors?.find((a) => a.targetKind === "task")?.status, "done");
    assert.equal(resolveNoticeVisualTone(healthyFailureTopic), "normal");

    const healthyNoVerdict = await emitFn({
      kind: "reminder",
      taskId: "task-build-failure-audit-2",
      title: "日历任务 · 每日排查构建失败日志",
      body: "今天全量构建零失败，无需人工介入。",
      dedupKey: "b14:healthy-failure-title-no-verdict",
    });
    assert.notEqual(healthyNoVerdict.urgent, true, "non-error prefix '日历任务 · ...失败...' must stay calm");
    assert.equal(healthyNoVerdict.anchors?.find((a) => a.targetKind === "task")?.status, "info");
    assert.equal(resolveNoticeVisualTone(healthyNoVerdict), "normal");

    // Prefix-anchored error titles ('定时投递失败 · ...' & '日历任务未得出结果 · ...') still classify as urgent error
    const deliveryFailedNotice = await emitFn({
      kind: "reminder",
      taskId: "task-delivery-err",
      title: "定时投递失败 · 每日排查",
      body: "定时任务投递失败：目标会话离线。",
      dedupKey: "b14:delivery-err",
    });
    assert.equal(deliveryFailedNotice.urgent, true);
    assert.equal(deliveryFailedNotice.anchors?.find((a) => a.targetKind === "task")?.status, "urgent");

    // Blocked alert keeps waiting status
    const blockedNotice = await emitFn({
      kind: "blocked",
      verdict: "decide",
      taskId: "task-approval-gate",
      title: "发布审批待确认",
      body: "灰度指标全部通过，等你确认是否全量放开。",
      dedupKey: "b14:blocked-gate",
    });
    assert.equal(blockedNotice.anchors?.find((a) => a.targetKind === "task")?.status, "waiting");
    assert.equal(resolveNoticeVisualTone(blockedNotice), "waiting");
  });

  test("NO_REPLY on scheduled briefing suppresses notice cleanly without posting a defensive essay", async (t) => {
    const { dir, store, workspace } = makeTempRelay();
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const dueMs = Date.parse("2026-12-24T11:00:00+08:00");
    workspace.upsertTask(makeRecurringBriefingTask(dueMs, { id: "task-b14-quiet" }));

    const notices: Notice[] = [];
    const asst = new Assistant({
      store,
      workspace,
      host: {
        devices: () => [],
        agents: () => [],
        call: async () => ({} as never),
        toViewers: () => {},
        log: () => {},
      },
      llm: async () => ({
        model: "test-model",
        stopReason: "end_turn",
        content: [{ type: "text", text: "NO_REPLY" }],
      }),
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => dueMs,
    });
    t.after(() => asst.close());
    asst.onNotice((n) => notices.push(n));

    await Promise.all(asst.tickCalendarTasks());
    assert.equal(notices.length, 0, "NO_REPLY on scheduled task must stay completely silent");
  });

  test("formatCalendarBriefingNoticeBody preserves Markdown up to 4000 chars, truncates cleanly without unbalanced delimiters, and keeps splitCalendarNoticeBodyAndDetails intact", () => {
    assert.equal(CALENDAR_BRIEFING_FULL_BODY_MAX_CHARS, 4_000);

    // Normalizes CRLF and collapses excessive blank lines while preserving full multi-paragraph structure
    const normalized = formatCalendarBriefingNoticeBody("导语  \r\n\r\n\r\n\r\n1. **要点一**\r\n2. `code_two`  ");
    assert.equal(normalized, "导语\n\n1. **要点一**\n2. `code_two`");

    // Multi-paragraph >4000-char briefing snaps cleanly on paragraph boundary
    const paragraphs = Array.from(
      { length: 24 },
      (_, idx) => `${idx + 1}. **第 ${idx + 1} 条行业简报标题**：${"内容摘要说明。".repeat(28)}`,
    );
    const overLimitMulti = paragraphs.join("\n\n");
    assert.ok(Array.from(overLimitMulti).length > CALENDAR_BRIEFING_FULL_BODY_MAX_CHARS);
    const trimmedMulti = formatCalendarBriefingNoticeBody(overLimitMulti);
    assert.ok(Array.from(trimmedMulti).length <= CALENDAR_BRIEFING_FULL_BODY_MAX_CHARS);
    assert.ok(trimmedMulti.endsWith("…"));
    assert.equal((trimmedMulti.match(/\*\*/g) ?? []).length % 2, 0, "paragraph-boundary cut must keep ** balanced");

    // Worst-case giant single line cut inside **bold** balances ** cleanly and stays <= limit
    const singleBoldOverLimit = `1. **${"核心要点更新".repeat(800)}**`;
    const trimmedSingleBold = formatCalendarBriefingNoticeBody(singleBoldOverLimit);
    assert.ok(Array.from(trimmedSingleBold).length <= CALENDAR_BRIEFING_FULL_BODY_MAX_CHARS);
    assert.ok(trimmedSingleBold.endsWith("**…"), `mid-bold cut must close ** cleanly, got tail: ${trimmedSingleBold.slice(-16)}`);
    assert.equal((trimmedSingleBold.match(/\*\*/g) ?? []).length % 2, 0);

    // Worst-case giant single line cut inside inline `code` closes backtick cleanly
    const singleCodeOverLimit = `1. \`${"metric_token_".repeat(400)}\``;
    const trimmedSingleCode = formatCalendarBriefingNoticeBody(singleCodeOverLimit);
    assert.ok(Array.from(trimmedSingleCode).length <= CALENDAR_BRIEFING_FULL_BODY_MAX_CHARS);
    assert.equal((trimmedSingleCode.match(/`/g) ?? []).length % 2, 0);

    // QA P2-1: ultra-long single line with `code **x` inside unclosed backtick closes ONLY backtick (zero bogus trailing **)
    const codeWithStarsOverLimit = `1. 摘要前缀 \`code **x ${"payload_".repeat(600)}\``;
    const trimmedCodeWithStars = formatCalendarBriefingNoticeBody(codeWithStarsOverLimit);
    assert.ok(Array.from(trimmedCodeWithStars).length <= CALENDAR_BRIEFING_FULL_BODY_MAX_CHARS);
    assert.ok(
      trimmedCodeWithStars.endsWith("`…") && !trimmedCodeWithStars.endsWith("`**…"),
      `unclosed code containing ** must close only backtick, got tail: ${trimmedCodeWithStars.slice(-16)}`,
    );
    assert.equal((trimmedCodeWithStars.match(/`/g) ?? []).length % 2, 0);

    // QA P2-1: fallback trim landing right on a lone trailing `*` inside an open `**bold` cleans the burr cleanly
    const burrBoundaryInput = `**${"a".repeat(3996)}*${"b".repeat(20)}**`;
    const trimmedBurr = formatCalendarBriefingNoticeBody(burrBoundaryInput);
    assert.ok(Array.from(trimmedBurr).length <= CALENDAR_BRIEFING_FULL_BODY_MAX_CHARS);
    assert.ok(!trimmedBurr.endsWith("***…"), `fallback trim must never leave trailing *** burr: ${trimmedBurr.slice(-16)}`);
    assert.ok(trimmedBurr.endsWith("**…"), `trimmed bold must close cleanly with **…: ${trimmedBurr.slice(-16)}`);
    assert.equal((trimmedBurr.match(/\*\*/g) ?? []).length % 2, 0);

    // Legacy splitCalendarNoticeBodyAndDetails contract remains 100% untouched
    assert.deepEqual(splitCalendarNoticeBodyAndDetails("第一行摘要\n第二行详情"), {
      body: "第一行摘要",
      details: "第二行详情",
    });

    // Prompt builder unit contract
    const promptText = buildScheduledTaskPromptLines(
      makeRecurringBriefingTask(Date.parse("2026-12-24T09:30:00+08:00")),
      "2026-12-24 09:30",
    ).join("\n");
    assert.match(promptText, /开篇直奔/);
    assert.match(promptText, /NO_REPLY/);
    assert.match(promptText, /不要.*一次性巡检快照.*额度数字.*每日状态日志.*长期记忆/);
  });
});
