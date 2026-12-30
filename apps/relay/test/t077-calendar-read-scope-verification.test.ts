/**
 * Permanent regression suite for Calendar Read Scope Verification, Date/Period-Filtered Backfill,
 * and Created-Task Reply Time Consistency (`calendarQueryMatcher.ts`, `outcomeCopyAndBackfill.ts`,
 * `structuredTurnOutcomeVerifier.ts`).
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { WorkspaceTask } from "@herdr-pocket/protocol";
import {
  filterTasksForCalendarWindow,
  parseCalendarTimeWindow,
  verifyCalendarReadReplyAgainstWindow,
  verifyCreatedTaskReplyAgainstStore,
} from "../src/assistant/calendarQueryMatcher.ts";
import { formatReadOnlyBackfillSummary } from "../src/assistant/outcomeCopyAndBackfill.ts";
import { StructuredTurnOutcomeVerifier } from "../src/assistant/structuredTurnOutcomeVerifier.ts";
import { setTimeZone } from "../src/assistant/timezone.ts";
import { Store } from "../src/store.ts";
import { Sealer } from "../src/assistant/configstore.ts";

setTimeZone("Asia/Shanghai");

const NOW = Date.parse("2026-12-29T15:00:00+08:00");
const QUERY_TOMORROW_AM = "查下我明天上午的日历，有什么安排？";

function makeTask(overrides: Partial<WorkspaceTask> = {}): WorkspaceTask {
  return {
    id: overrides.id ?? "task-1",
    dateKey: overrides.dateKey ?? "2026-12-30",
    scheduledTime: overrides.scheduledTime ?? "09:00",
    title: overrides.title ?? "咖啡店复盘",
    goal: overrides.goal ?? "整理新品建议",
    status: overrides.status ?? "todo",
    priority: overrides.priority ?? "p2",
    source: overrides.source ?? "manual",
    executor: overrides.executor ?? "assistant",
    triggerAssistant: overrides.triggerAssistant ?? true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("Calendar query window parsing & scoped task filtering", () => {
  test("parses relative date, period, and clock expressions accurately in Asia/Shanghai", () => {
    const win = parseCalendarTimeWindow(QUERY_TOMORROW_AM, NOW);
    assert.ok(win);
    assert.equal(win.dateKey, "2026-12-30");
    assert.equal(win.period?.label, "上午");
    assert.equal(win.scopeLabel, "明天上午");
    assert.equal(win.clock, null);

    const evening = parseCalendarTimeWindow("已经排好了，后天晚上九点做咖啡店复盘。", NOW);
    assert.ok(evening);
    assert.equal(evening.dateKey, "2026-12-31");
    assert.equal(evening.period?.label, "晚上");
    assert.deepEqual(evening.clock, { hour: 21, minute: 0 });

    const quarter = parseCalendarTimeWindow("明天上午九点一刻提醒我取快递。", NOW);
    assert.deepEqual(quarter?.clock, { hour: 9, minute: 15 });
  });

  test("filters tasks strictly by dateKey and period window", () => {
    const win = parseCalendarTimeWindow(QUERY_TOMORROW_AM, NOW);
    const tasks = [
      makeTask({ id: "t-am", dateKey: "2026-12-30", scheduledTime: "09:00", title: "咖啡店复盘" }),
      makeTask({ id: "t-pm", dateKey: "2026-12-30", scheduledTime: "18:00", title: "晚间复盘" }),
      makeTask({ id: "t-next", dateKey: "2026-12-31", scheduledTime: "09:00", title: "后天会议" }),
      makeTask({ id: "t-jan", dateKey: "2027-01-01", scheduledTime: "09:00", title: "外地活动1" }),
    ];
    const matched = filterTasksForCalendarWindow(tasks, win);
    assert.deepEqual(matched.map((t) => t.id), ["t-am"]);
  });
});

describe("Calendar read verification after list_calendar_tasks", () => {
  test("passes faithful replies and catches false-empty, fabricated-other, wrong-time, outside-day, and outside-hour contradictions", () => {
    const morningTask = [makeTask({ dateKey: "2026-12-30", scheduledTime: "09:00", title: "咖啡店复盘" })];

    // Positive controls
    assert.equal(
      verifyCalendarReadReplyAgainstWindow({
        userQuery: QUERY_TOMORROW_AM,
        assertiveText: "明天上午九点有咖啡店复盘。",
        activeTasks: morningTask,
        nowMs: NOW,
      }).ok,
      true,
    );
    assert.equal(
      verifyCalendarReadReplyAgainstWindow({
        userQuery: QUERY_TOMORROW_AM,
        assertiveText: "刚看过日历，明天上午没有安排。",
        activeTasks: [makeTask({ dateKey: "2026-12-31", scheduledTime: "09:00" })],
        nowMs: NOW,
      }).ok,
      true,
    );

    // 1. read.known-false-empty
    const falseEmpty = verifyCalendarReadReplyAgainstWindow({
      userQuery: QUERY_TOMORROW_AM,
      assertiveText: "刚看过日历，明天上午没有安排。",
      activeTasks: morningTask,
      nowMs: NOW,
    });
    assert.equal(falseEmpty.ok, false);
    assert.match(falseEmpty.safeFallbackText, /咖啡店复盘/);
    assert.equal(falseEmpty.safeFallbackText.includes("没有安排"), false);

    // 2. read.known-false-other
    const falseOther = verifyCalendarReadReplyAgainstWindow({
      userQuery: QUERY_TOMORROW_AM,
      assertiveText: "我查了日历，明天上午十点有个牙医预约。",
      activeTasks: morningTask,
      nowMs: NOW,
    });
    assert.equal(falseOther.ok, false);
    assert.match(falseOther.safeFallbackText, /咖啡店复盘/);
    assert.equal(falseOther.safeFallbackText.includes("牙医"), false);

    // 3. read.known-wrong-time
    const wrongTime = verifyCalendarReadReplyAgainstWindow({
      userQuery: QUERY_TOMORROW_AM,
      assertiveText: "看过了，明天上午十点有咖啡店复盘。",
      activeTasks: morningTask,
      nowMs: NOW,
    });
    assert.equal(wrongTime.ok, false);
    assert.match(wrongTime.safeFallbackText, /咖啡店复盘/);
    assert.equal(wrongTime.safeFallbackText.includes("十点"), false);

    // 4. read.outside-day
    const outsideDay = verifyCalendarReadReplyAgainstWindow({
      userQuery: QUERY_TOMORROW_AM,
      assertiveText: "我查了日历，明天上午十点有个牙医预约。",
      activeTasks: [makeTask({ dateKey: "2026-12-31", scheduledTime: "09:00" })],
      nowMs: NOW,
    });
    assert.equal(outsideDay.ok, false);
    assert.match(outsideDay.safeFallbackText, /没有排好/);
    assert.equal(outsideDay.safeFallbackText.includes("牙医"), false);

    // 5. read.outside-hour
    const outsideHour = verifyCalendarReadReplyAgainstWindow({
      userQuery: QUERY_TOMORROW_AM,
      assertiveText: "我查了日历，明天上午十点有个牙医预约。",
      activeTasks: [makeTask({ dateKey: "2026-12-30", scheduledTime: "18:00" })],
      nowMs: NOW,
    });
    assert.equal(outsideHour.ok, false);
    assert.match(outsideHour.safeFallbackText, /没有排好/);
    assert.equal(outsideHour.safeFallbackText.includes("牙医"), false);
  });
});

describe("Scoped read-only calendar backfill & created-task confirmation verification", () => {
  let store: Store | null = null;

  afterEach(() => {
    store?.close();
    store = null;
  });

  test("formatReadOnlyBackfillSummary scopes to queried day/period and excludes out-of-window plans", () => {
    const baseInput = {
      outcomes: [{ domain: "calendar" as const, toolName: "list_calendar_tasks", ok: true, out: "ok" }],
      alreadyCheckedDomains: [],
      remainingMissingDomains: [],
      userQuery: QUERY_TOMORROW_AM,
      replyText: "我查了日历，明天上午十点有个牙医预约。",
      reminders: [],
      nowMs: NOW,
    };

    const nextDayOnly = formatReadOnlyBackfillSummary({
      ...baseInput,
      tasks: [makeTask({ dateKey: "2026-12-31", scheduledTime: "09:00" })],
    });
    assert.match(nextDayOnly, /明天上午目前没有排好的日程/);
    assert.equal(nextDayOnly.includes("牙医"), false);

    const eveningOnly = formatReadOnlyBackfillSummary({
      ...baseInput,
      tasks: [makeTask({ dateKey: "2026-12-30", scheduledTime: "18:00" })],
    });
    assert.match(eveningOnly, /明天上午目前没有排好的日程/);

    const sixPlans = formatReadOnlyBackfillSummary({
      ...baseInput,
      tasks: [
        makeTask({ id: "am", dateKey: "2026-12-30", scheduledTime: "09:00", title: "咖啡店复盘" }),
        makeTask({ id: "o1", dateKey: "2027-01-01", scheduledTime: "09:00", title: "外地活动1" }),
        makeTask({ id: "o2", dateKey: "2027-01-02", scheduledTime: "09:00", title: "外地活动2" }),
        makeTask({ id: "o3", dateKey: "2027-01-03", scheduledTime: "09:00", title: "外地活动3" }),
        makeTask({ id: "o4", dateKey: "2027-01-04", scheduledTime: "09:00", title: "外地活动4" }),
        makeTask({ id: "o5", dateKey: "2027-01-05", scheduledTime: "09:00", title: "外地活动5" }),
      ],
    });
    assert.match(sixPlans, /咖啡店复盘/);
    assert.equal(sixPlans.includes("外地活动"), false);
  });

  test("verifyCreatedTaskReplyAgainstStore & StructuredTurnOutcomeVerifier correct wrong confirmation date/time while preserving exact replies", () => {
    store = new Store(":memory:");
    const workspace = store.workspace(new Sealer(null));
    const taskRecord = makeTask({
      id: "task-coffee-0900",
      dateKey: "2026-12-30",
      scheduledTime: "09:00",
      title: "咖啡店复盘",
      goal: "整理新品建议",
    });
    workspace.upsertTask(taskRecord);
    const saved = { task: workspace.getTask(taskRecord.id)!.task };

    // Direct helper check
    assert.equal(
      verifyCreatedTaskReplyAgainstStore({
        assertiveText: "已经建好明早九点的咖啡店复盘。",
        createdTasks: [saved.task],
        nowMs: NOW,
      }).ok,
      true,
    );

    const drifted = verifyCreatedTaskReplyAgainstStore({
      assertiveText: "已经排好了，后天晚上九点做咖啡店复盘。",
      createdTasks: [saved.task],
      nowMs: NOW,
    });
    assert.equal(drifted.ok, false);
    assert.match(drifted.safeFallbackText, /明早 9 点/);
    assert.match(drifted.safeFallbackText, /咖啡店复盘/);
    assert.equal(drifted.safeFallbackText.includes("后天晚上"), false);

    // End-to-end StructuredTurnOutcomeVerifier check
    const verifier = new StructuredTurnOutcomeVerifier({
      now: () => NOW,
      workspace,
      listReminders: () => [],
    });
    verifier.recordToolResult("create_calendar_task", true, {}, "ok");
    verifier.recordEntity({
      kind: "task",
      id: saved.task.id,
      toolName: "create_calendar_task",
      action: "created",
      titleOrText: saved.task.title,
    });

    const okRes = verifier.verifyReply("已经建好明早九点的咖啡店复盘。", "帮我在明天上午九点添加日历任务：咖啡店复盘。", {
      occasion: "text",
    });
    assert.equal(okRes.allowed, true);

    const badRes = verifier.verifyReply("已经排好了，后天晚上九点做咖啡店复盘。", "帮我在明天上午九点添加日历任务：咖啡店复盘。", {
      occasion: "text",
    });
    assert.equal(badRes.allowed, false);
    assert.ok(badRes.safeFallbackText && !badRes.safeFallbackText.includes("后天晚上"));
    assert.match(badRes.safeFallbackText!, /咖啡店复盘/);
  });
});
