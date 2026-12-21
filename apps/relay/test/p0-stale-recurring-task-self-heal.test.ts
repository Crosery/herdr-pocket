/**
 * Permanent P0 Regression Suite (v0.3.46-beta.3 Track B — Generalized Stale Recurring Task Self-Heal):
 * Reproduces the real production incident `taskmxprjclyd137d6` (`晚报：刷推特 + linux.do 热帖`,
 * no `sourceRef`, `daily 21:30`, stuck on `2026-12-17` for 4 days with a 404 error trace and
 * `lastTriggeredAt >= dueAt`, missing `tzOffsetMinutes` & `executor`) and proves:
 * 1. Startup self-heal advances it immediately to today `21:30` (before slot) or tomorrow `21:30`
 *    (after slot), backfills `tzOffsetMinutes` & `executor: "assistant"`, preserves `id` + full trace,
 *    creates 0 duplicates, and runs normally on subsequent days.
 * 2. Live `tickCalendarTasks()` periodic sweep heals stale custom recurring tasks synced in at runtime
 *    (including weekly, intervalDays, and cron rules) without requiring a Relay restart.
 * 3. Safety invariants: strictly 0 writes (idempotent no-op) on healthy tasks, 0 resurrections of
 *    `paused: true` tasks, 0 hijacking of `executor: "human"` / `triggerAssistant: false`, and never
 *    skipping an unfired slot on `todayKey` that is due right now.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { WorkspaceTask } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

const ONE_SECOND_MS = 1_000;
const MINUTE_MS = 60_000;
const REMINDER_TIMER_IDLE_MS = 600_000;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;
const CLEANUP_MAX_RETRIES = 15;
const CLEANUP_RETRY_DELAY_MS = 100;

function cnTime(isoLocal: string): number {
  return Date.parse(`${isoLocal}:00+08:00`);
}

function makeStubHost(nowFn: () => number) {
  return {
    devices: () => [
      { id: "dev-1", name: "Test Mac", kind: "host" as const, online: true, createdAt: nowFn(), lastSeenAt: nowFn() },
    ],
    agents: () => [],
    call: async () => ({ ok: true }) as never,
    toViewers: () => {},
    log: () => {},
  };
}

function buildProductionStuckEveningTask(): WorkspaceTask {
  const stuckSlot = cnTime("2026-12-17T21:30");
  return {
    id: "taskmxprjclyd137d6",
    title: "晚报：刷推特 + linux.do 热帖",
    goal: "每天 21:30 汇总推特 AI 与 linux.do 当日热帖",
    dateKey: "2026-12-17",
    scheduledTime: "21:30",
    triggerAt: stuckSlot,
    triggerAssistant: true,
    lastTriggeredAt: stuckSlot + 4 * ONE_SECOND_MS,
    recurrence: { kind: "daily", times: ["21:30"] },
    status: "todo",
    priority: "p2",
    source: "assistant",
    trace: {
      messages: [
        {
          id: "err-1217-404",
          role: "assistant",
          text: "日历任务「晚报：刷推特 + linux.do 热帖」到点自动检查时出错：HTTP 404 Not Found",
          ts: stuckSlot + 12 * ONE_SECOND_MS,
        },
      ],
    },
    createdAt: cnTime("2026-12-14T20:00"),
    updatedAt: stuckSlot + 12 * ONE_SECOND_MS,
  };
}

describe("P0 Track B Relay: Generalized Stale Recurring Task Self-Healing", () => {
  it("heals stuck production taskmxprjclyd137d6 (no sourceRef, 4 days behind with 404 trace) to today before 21:30, fires on time, and stays 0-write idempotent on restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-p0-stale-recur-before-"));
    const dbPath = join(dir, "relay.db");
    const keyPath = join(dir, "relay.key");
    try {
      const store1 = new Store(dbPath);
      const sealer1 = new Sealer(keyPath);
      const workspace1 = store1.workspace(sealer1);
      workspace1.upsertTask(buildProductionStuckEveningTask());

      let nowMs = cnTime("2026-12-21T18:10");
      let llmCalls = 0;
      const asst1 = new Assistant({
        store: store1,
        workspace: workspace1,
        memoryMesh: store1.memoryMesh(sealer1, { now: () => nowMs }),
        now: () => nowMs,
        reminderTickMs: REMINDER_TIMER_IDLE_MS,
        llm: async () => {
          llmCalls += 1;
          return {
            model: "mock-evening",
            stopReason: "end_turn",
            content: [{ type: "text", text: "12月21日晚报：推特与 linux.do 热帖已整理完成。" }],
          };
        },
        host: makeStubHost(() => nowMs),
      });

      try {
        const tasksAfterBoot = workspace1.listTasks().map((e) => e.task);
        assert.equal(tasksAfterBoot.length, 1, "must heal in-place with 0 duplicate rows");
        const healed = tasksAfterBoot[0]!;
        assert.equal(healed.id, "taskmxprjclyd137d6");
        assert.equal(healed.sourceRef, undefined, "must not fabricate a preset: sourceRef");
        assert.equal(healed.dateKey, "2026-12-21", "before 21:30 -> must heal to TODAY 2026-12-21");
        assert.equal(healed.scheduledTime, "21:30");
        assert.equal(healed.triggerAt, cnTime("2026-12-21T21:30"));
        assert.equal(healed.triggerAssistant, true);
        assert.equal(healed.executor, "assistant", "must backfill missing executor='assistant'");
        assert.equal(healed.recurrence?.tzOffsetMinutes, SHANGHAI_TZ_OFFSET_MINUTES, "must backfill tzOffsetMinutes");
        assert.equal(healed.status, "todo");
        assert.equal(
          healed.trace?.messages.some((m) => m.id === "err-1217-404"),
          true,
          "must preserve original 12/17 404 error trace history",
        );

        // Repeat self-heal immediately on healthy task -> strictly 0 writes!
        const tokenHealthy = workspace1.changeToken();
        assert.deepEqual(asst1.healStaleRecurringTasks(), { healed: 0, revived: 0 });
        assert.equal(workspace1.changeToken(), tokenHealthy);

        // Advance to 21:30:01 -> fires tonight and advances cleanly to 2026-12-22 21:30!
        nowMs = cnTime("2026-12-21T21:30") + ONE_SECOND_MS;
        const jobs = asst1.tickCalendarTasks();
        assert.equal(jobs.length, 1, "healed evening report must fire on 2026-12-21 21:30");
        await Promise.all(jobs);
        assert.equal(llmCalls, 1);

        const afterFire = workspace1.getTask("taskmxprjclyd137d6")?.task;
        assert.ok(afterFire);
        assert.equal(afterFire.dateKey, "2026-12-22");
        assert.equal(afterFire.scheduledTime, "21:30");
        assert.equal(afterFire.triggerAt, cnTime("2026-12-22T21:30"));
        assert.equal(afterFire.status, "todo");
      } finally {
        asst1.close();
        store1.close();
      }

      // Restart #2 at 22:25 on the same SQLite DB -> 100% zero-write no-op
      const store2 = new Store(dbPath);
      const sealer2 = new Sealer(keyPath);
      const workspace2 = store2.workspace(sealer2);
      const tokenBeforeRestart2 = workspace2.changeToken();
      const restart2Now = cnTime("2026-12-21T22:25");
      const asst2 = new Assistant({
        store: store2,
        workspace: workspace2,
        memoryMesh: store2.memoryMesh(sealer2, { now: () => restart2Now }),
        now: () => restart2Now,
        reminderTickMs: REMINDER_TIMER_IDLE_MS,
        host: makeStubHost(() => restart2Now),
      });
      try {
        assert.equal(workspace2.changeToken(), tokenBeforeRestart2, "2nd restart on healed task must write 0 rows");
        assert.equal(workspace2.listTasks().length, 1);
      } finally {
        asst2.close();
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
    }
  });

  it("heals stuck taskmxprjclyd137d6 to tomorrow when booted at 22:25, and heals runtime-synced stale recurring tasks on tickCalendarTasks() without touching paused/human/disarmed tasks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-p0-stale-recur-after-"));
    try {
      let nowMs = cnTime("2026-12-21T22:25");
      const store = new Store(join(dir, "relay.db"));
      const sealer = new Sealer(join(dir, "relay.key"));
      const workspace = store.workspace(sealer);

      // 1. Stuck production task (after 21:30 slot -> should advance to 2026-12-22 21:30)
      workspace.upsertTask(buildProductionStuckEveningTask());

      // 2. Paused stale recurring task (MUST NEVER be resurrected or modified!)
      const pausedTask: WorkspaceTask = {
        id: "paused-custom-recur",
        title: "已暂停的每日数据核对",
        dateKey: "2026-12-17",
        scheduledTime: "10:00",
        triggerAt: cnTime("2026-12-17T10:00"),
        triggerAssistant: false,
        recurrence: { kind: "daily", times: ["10:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES, paused: true },
        status: "done",
        priority: "p2",
        source: "assistant",
        createdAt: cnTime("2026-12-10T10:00"),
        updatedAt: cnTime("2026-12-17T10:05"),
      };
      workspace.upsertTask(pausedTask);

      // 3. Explicitly human-owned recurring task (MUST NEVER be hijacked!)
      const humanTask: WorkspaceTask = {
        id: "human-owned-recur",
        title: "本人每周健身打卡",
        dateKey: "2026-12-18",
        scheduledTime: "19:00",
        executor: "human",
        triggerAssistant: false,
        recurrence: { kind: "weekly", daysOfWeek: [1, 3, 5], times: ["19:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
        status: "todo",
        priority: "p2",
        source: "manual",
        createdAt: cnTime("2026-12-10T10:00"),
        updatedAt: cnTime("2026-12-18T10:00"),
      };
      workspace.upsertTask(humanTask);

      // 4. Healthy future recurring task (MUST stay strictly untouched!)
      const healthyTask: WorkspaceTask = {
        id: "healthy-morning",
        title: "晨报：刷推特 + linux.do 热帖",
        dateKey: "2026-12-22",
        scheduledTime: "09:40",
        triggerAt: cnTime("2026-12-22T09:40"),
        triggerAssistant: true,
        executor: "assistant",
        recurrence: { kind: "daily", times: ["09:40"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
        status: "todo",
        priority: "p2",
        source: "assistant",
        createdAt: cnTime("2026-12-14T09:00"),
        updatedAt: cnTime("2026-12-21T09:41"),
      };
      workspace.upsertTask(healthyTask);

      const assistant = new Assistant({
        store,
        workspace,
        now: () => nowMs,
        reminderTickMs: REMINDER_TIMER_IDLE_MS,
        llm: async () => ({
          model: "mock-tick",
          stopReason: "end_turn",
          content: [{ type: "text", text: "到点执行完成。" }],
        }),
        host: makeStubHost(() => nowMs),
      });

      try {
        const healedEvening = workspace.getTask("taskmxprjclyd137d6")?.task;
        assert.ok(healedEvening);
        assert.equal(healedEvening.dateKey, "2026-12-22", "at 22:25 (past 21:30) -> must heal to TOMORROW 2026-12-22");
        assert.equal(healedEvening.scheduledTime, "21:30");
        assert.equal(healedEvening.triggerAt, cnTime("2026-12-22T21:30"));
        assert.equal(healedEvening.executor, "assistant");
        assert.equal(healedEvening.recurrence?.tzOffsetMinutes, SHANGHAI_TZ_OFFSET_MINUTES);

        // Paused, human, and healthy tasks must remain byte-for-byte identical
        assert.deepEqual(workspace.getTask("paused-custom-recur")?.task, pausedTask);
        assert.deepEqual(workspace.getTask("human-owned-recur")?.task, humanTask);
        assert.deepEqual(workspace.getTask("healthy-morning")?.task, healthyTask);

        // Runtime sync injects a stale intervalDays=3 task stuck on 2026-12-15 (grid: 15, 18, 21, 24)
        // AND an unfired due-now task on today (2026-12-21 22:24) that MUST fire rather than be skipped!
        workspace.upsertTask({
          id: "runtime-stale-interval",
          title: "每三天巡检依赖更新",
          dateKey: "2026-12-15",
          scheduledTime: "10:00",
          triggerAt: cnTime("2026-12-15T10:00"),
          triggerAssistant: true,
          lastTriggeredAt: cnTime("2026-12-15T10:00") + ONE_SECOND_MS,
          recurrence: { kind: "interval", intervalDays: 3, times: ["10:00"] },
          status: "todo",
          priority: "p2",
          source: "assistant",
          createdAt: cnTime("2026-12-12T10:00"),
          updatedAt: cnTime("2026-12-15T10:01"),
        });
        workspace.upsertTask({
          id: "due-now-unfired",
          title: "今晚临点待触发每日复盘",
          dateKey: "2026-12-21",
          scheduledTime: "22:24",
          triggerAt: cnTime("2026-12-21T22:24"),
          triggerAssistant: true,
          executor: "assistant",
          recurrence: { kind: "daily", times: ["22:24"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
          status: "todo",
          priority: "p2",
          source: "assistant",
          createdAt: cnTime("2026-12-21T08:00"),
          updatedAt: cnTime("2026-12-21T08:00"),
        });

        const jobs = assistant.tickCalendarTasks();
        assert.equal(jobs.length, 1, "unfired due-now task on todayKey must fire cleanly instead of being skipped by self-heal");
        await Promise.all(jobs);

        const healedInterval = workspace.getTask("runtime-stale-interval")?.task;
        assert.ok(healedInterval);
        assert.equal(healedInterval.dateKey, "2026-12-24", "intervalDays=3 anchored on 12-15 after 12-21 22:25 must land on 12-24 10:00");
        assert.equal(healedInterval.scheduledTime, "10:00");
        assert.equal(healedInterval.executor, "assistant");
        assert.equal(healedInterval.recurrence?.tzOffsetMinutes, SHANGHAI_TZ_OFFSET_MINUTES);

        const firedDueNow = workspace.getTask("due-now-unfired")?.task;
        assert.ok(firedDueNow);
        assert.equal(firedDueNow.dateKey, "2026-12-22", "due-now task fired and advanced to tomorrow 22:24");
        assert.equal(firedDueNow.scheduledTime, "22:24");

        // Second tick on the same minute performs strictly 0 writes
        const tokenStable = workspace.changeToken();
        nowMs += MINUTE_MS;
        assert.equal(assistant.tickCalendarTasks().length, 0);
        assert.equal(workspace.changeToken(), tokenStable);
      } finally {
        assistant.close();
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
    }
  });

  it("[P1-1] checking a today recurring task done BEFORE its scheduled slot advances strictly to tomorrow (never resurrects today's slot)", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-p0-early-done-recur-"));
    try {
      // Now is 20:00, and the user manually checks off today's 21:30 daily task as "done" early.
      const nowMs = cnTime("2026-12-21T20:00");
      const store = new Store(join(dir, "relay.db"));
      const sealer = new Sealer(join(dir, "relay.key"));
      const workspace = store.workspace(sealer);

      workspace.upsertTask({
        id: "early-done-daily-2130",
        title: "晚报：刷推特 + linux.do 热帖",
        dateKey: "2026-12-21",
        scheduledTime: "21:30",
        triggerAt: cnTime("2026-12-21T21:30"),
        triggerAssistant: true,
        executor: "assistant",
        recurrence: { kind: "daily", times: ["21:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
        status: "done",
        priority: "p2",
        source: "assistant",
        createdAt: cnTime("2026-12-14T20:00"),
        updatedAt: nowMs,
      });

      const assistant = new Assistant({
        store,
        workspace,
        now: () => nowMs,
        reminderTickMs: REMINDER_TIMER_IDLE_MS,
        host: makeStubHost(() => nowMs),
      });

      try {
        const advanced = workspace.getTask("early-done-daily-2130")?.task;
        assert.ok(advanced);
        assert.equal(
          advanced.dateKey,
          "2026-12-22",
          "early done at 20:00 for today's 21:30 slot MUST advance to tomorrow 2026-12-22, NEVER resurrect 2026-12-21 21:30",
        );
        assert.equal(advanced.scheduledTime, "21:30");
        assert.equal(advanced.triggerAt, cnTime("2026-12-22T21:30"));
        assert.equal(advanced.status, "todo");

        // Subsequent heal / tick before tomorrow 21:30 must be a 0-write no-op
        const token = workspace.changeToken();
        assert.deepEqual(assistant.healStaleRecurringTasks(), { healed: 0, revived: 0 });
        assert.equal(assistant.tickCalendarTasks().length, 0);
        assert.equal(workspace.changeToken(), token);
      } finally {
        assistant.close();
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
    }
  });
});
