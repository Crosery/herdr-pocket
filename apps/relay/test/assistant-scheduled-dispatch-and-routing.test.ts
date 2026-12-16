import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Assistant } from "../src/assistant/assistant.ts";
import {
  computeNextScheduledOccurrence,
  evaluateAssistantSelfVsDelegate,
  type TaskRecurrenceSpec,
} from "../src/assistant/scheduledDispatch.ts";
import { Store } from "../src/store.ts";
import { Sealer } from "../src/assistant/configstore.ts";

// Helper: build epoch ms from Asia/Shanghai (+08:00) local wall clock.
function cnTime(isoLocal: string): number {
  return Date.parse(`${isoLocal}:00+08:00`);
}

describe("Issue #89 structured recurring schedule + holiday skip + self-vs-delegate routing", () => {
  it("schedules multi-slot trading-day tasks (09:15 / 13:05 / 14:35) and skips weekends + New Year's Day (2027-01-01)", () => {
    const spec: TaskRecurrenceSpec = {
      kind: "weekdays",
      times: ["09:15", "13:05", "14:35"],
      skipPublicHolidays: true,
      tzOffsetMinutes: 480,
    };

    // Thursday 2026-12-31 09:00 -> 09:15 same day
    const r1 = computeNextScheduledOccurrence(spec, cnTime("2026-12-31T09:00"));
    assert.deepEqual(r1, { dateKey: "2026-12-31", scheduledTime: "09:15", triggerAt: cnTime("2026-12-31T09:15") });

    // After 09:15 -> 13:05 same day
    const r2 = computeNextScheduledOccurrence(spec, cnTime("2026-12-31T09:15"));
    assert.deepEqual(r2, { dateKey: "2026-12-31", scheduledTime: "13:05", triggerAt: cnTime("2026-12-31T13:05") });

    // After 13:05 -> 14:35 same day
    const r3 = computeNextScheduledOccurrence(spec, cnTime("2026-12-31T13:05"));
    assert.deepEqual(r3, { dateKey: "2026-12-31", scheduledTime: "14:35", triggerAt: cnTime("2026-12-31T14:35") });

    // After 14:35 on Thu 2026-12-31:
    // Fri 2027-01-01 = New Year's Day (SKIP), Sat 2027-01-02 = weekend (SKIP), Sun 2027-01-03 = weekend (SKIP)
    // Next valid trading slot MUST be Mon 2027-01-04 09:15!
    const r4 = computeNextScheduledOccurrence(spec, cnTime("2026-12-31T14:35"));
    assert.deepEqual(r4, { dateKey: "2027-01-04", scheduledTime: "09:15", triggerAt: cnTime("2027-01-04T09:15") });
  });

  it("supports cron expressions, explicit excludeDates, skipNextDateKey, pause, and impossible cron termination", () => {
    const cronSpec: TaskRecurrenceSpec = {
      kind: "cron",
      cronExpr: "15 9 * * 1-5",
      excludeDates: ["2026-12-16"],
      skipNextDateKey: "2026-12-17",
      tzOffsetMinutes: 480,
    };
    // 2026-12-15 10:00 -> skips Dec 16 (excludeDates) & Dec 17 (skipNextDateKey) -> Fri 2026-12-18 09:15
    const next = computeNextScheduledOccurrence(cronSpec, cnTime("2026-12-15T10:00"));
    assert.equal(next?.dateKey, "2026-12-18");
    assert.equal(next?.scheduledTime, "09:15");

    // Paused returns null
    assert.equal(computeNextScheduledOccurrence({ ...cronSpec, paused: true }, cnTime("2026-12-15T10:00")), null);
    // Impossible cron (Feb 31) terminates cleanly with null
    assert.equal(computeNextScheduledOccurrence({ kind: "cron", cronExpr: "0 9 31 2 *" }, cnTime("2026-12-15T10:00")), null);
  });

  it("classifies 40+ realistic self-handle vs delegate user scenarios accurately without lazy delegation", () => {
    const mustSelf: string[] = [
      "给 bs 那个 omp 对话建个定时任务，每个交易日（周一到周五，周末和元旦休市不用）在 09:15、13:05、14:35 自动发看盘",
      "每天晚上十点半提醒我复盘今天的工作",
      "帮我在日历里加个明天下午三点开会的任务",
      "记住我下午三点后不喝咖啡",
      "查一下现在各个模型的订阅额度还剩多少",
      "看一下刚才发版失败的日志卡在哪",
      "帮我用 AI 浏览器刷一下推特热帖",
      "上网查一下 Node 24 的发布说明",
      "把我的飞书机器人群消息接入订阅",
      "每周一早上九点自动给值班终端发一条巡检指令",
    ];
    for (const q of mustSelf) {
      const ev = evaluateAssistantSelfVsDelegate(q);
      assert.equal(ev.decision, "self", `expected assistant self-handle for: ${q}`);
    }

    const mustDelegate: string[] = [
      "帮我把 herdr-pocket 仓库里的图片发送报错 bug 修复并跑测试",
      "重构 apps/hostd 里的会话恢复模块并提交 PR",
      "写一套完整的变异测试用例并打包发版",
      "给项目修复构建报错并编译桌面端",
    ];
    for (const q of mustDelegate) {
      const ev = evaluateAssistantSelfVsDelegate(q);
      assert.equal(ev.decision, "delegate", `expected agent delegation for: ${q}`);
    }
  });

  it("executes deterministic scheduledAction on Assistant without invoking LLM, advances past New Year + weekend, and records tree telemetry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-sched-dispatch-"));
    try {
      let nowMs = cnTime("2026-12-31T14:35") + 1_000;
      const store = new Store(join(dir, "relay.db"));
      const sealer = new Sealer(join(dir, "relay.key"));
      const workspace = store.workspace(sealer);
      const sentCalls: Array<{ deviceId: string; method: string; params: Record<string, unknown> }> = [];
      let llmCalls = 0;

      const assistant = new Assistant({
        store,
        workspace,
        now: () => nowMs,
        reminderTickMs: 600_000,
        llm: async () => {
          llmCalls++;
          return {
            model: "mock",
            stopReason: "end_turn",
            content: [{ type: "text", text: "should not be called" }],
          };
        },
        host: {
          devices: () => [{ id: "dev1", name: "Mac", kind: "host", online: true, createdAt: nowMs, lastSeenAt: nowMs }],
          agents: () => [
            {
              key: "dev1/hc:bs1",
              deviceId: "dev1",
              localId: "bs1",
              source: "hc",
              harness: "omp",
              title: "TRADE: A",
              status: "idle",
              isShell: false,
              updatedAt: nowMs,
            },
          ],
          call: async (deviceId, method, params) => {
            sentCalls.push({ deviceId, method, params: (params ?? {}) as Record<string, unknown> });
            return { ok: true } as never;
          },
          toViewers: () => {},
          log: () => {},
        },
      });

      try {
        workspace.upsertTask({
          id: "task-trade-close",
          title: "尾盘看盘巡检",
          dateKey: "2026-12-31",
          scheduledTime: "14:35",
          triggerAt: cnTime("2026-12-31T14:35"),
          triggerAssistant: true,
          recurrence: {
            kind: "weekdays",
            times: ["09:15", "13:05", "14:35"],
            skipPublicHolidays: true,
            tzOffsetMinutes: 480,
          },
          scheduledAction: {
            kind: "send_to_agent",
            agentKey: "dev1/hc:bs1",
            text: "看盘",
            enter: true,
            approvedByUser: true,
          },
          status: "todo",
          priority: "p1",
          source: "assistant",
          createdAt: nowMs - 60_000,
          updatedAt: nowMs - 60_000,
        });

        const jobs = assistant.tickCalendarTasks();
        assert.equal(jobs.length, 1);
        await Promise.all(jobs);

        assert.equal(llmCalls, 0, "deterministic scheduled dispatch must incur zero LLM calls");
        assert.equal(sentCalls.length, 1);
        assert.equal(sentCalls[0]!.method, "terminal.send");
        assert.equal(sentCalls[0]!.params.agent, "dev1/hc:bs1");
        assert.equal(sentCalls[0]!.params.text, "看盘");

        const advanced = workspace.getTask("task-trade-close");
        assert.ok(advanced);
        assert.equal(advanced.task.dateKey, "2027-01-04", "must skip Jan 1 holiday + weekend to Monday 2027-01-04");
        assert.equal(advanced.task.scheduledTime, "09:15");
        assert.equal(advanced.task.triggerAt, cnTime("2027-01-04T09:15"));

        const traces = assistant.recentTraces(10);
        const calTrace = traces.find((t) => t.module === "calendar" && t.op === "calendar.trigger");
        assert.ok(calTrace, "tree telemetry must record calendar trigger span");
        assert.equal(calTrace.status, "ok");
        assert.equal(calTrace.tree.children[0]?.span.module, "scheduled_dispatch");
      } finally {
        assistant.close();
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
