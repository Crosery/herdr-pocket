/**
 * Permanent P0 Regression Suite (v0.3.46-beta.3 Track B — Protocol Recurring Calendar Projection SSOT):
 * Verifies `matchesRecurringTaskOnDate`, `projectCalendarTasksForDate`,
 * `formatProjectedTaskOccurrenceBadge`, and `summarizeAssistantScheduleMix` across:
 * - daily / weekdays / weekly (`daysOfWeek` & `weekdays`) / interval (`intervalDays`) / cron / legacy side-schedule-v1
 * - today carryover (`completed_today`) for daily routines that already ran earlier today & rolled to tomorrow
 * - future date projection (`projected_future`) without mutating stored `id` or fields
 * - past dates NEVER projecting ghost occurrences
 * - paused tasks, one-off tasks, backlog tasks, excluded dates, weekends & statutory holidays
 * - cross-month, cross-year, and leap-year (2024-02-29 / 2028-02-29 / non-leap 2026-02-28) calendar boundaries.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  addCalendarDaysUtc,
  diffCalendarDaysUtc,
  formatProjectedTaskOccurrenceBadge,
  isActiveRecurringTask,
  isDailyRecurringTask,
  matchesCronDateKey,
  matchesRecurringTaskOnDate,
  projectCalendarTasksForDate,
  summarizeAssistantScheduleMix,
  type WorkspaceTask,
} from "../src/index.ts";

const BASE_CREATED_AT = Date.parse("2026-12-10T09:00:00+08:00");
const SHANGHAI_TZ_OFFSET = 480;

function makeTask(overrides: Partial<WorkspaceTask> & { id: string }): WorkspaceTask {
  return {
    title: "测试任务",
    dateKey: "2026-12-21",
    status: "todo",
    priority: "p2",
    source: "assistant",
    executor: "assistant",
    triggerAssistant: true,
    createdAt: BASE_CREATED_AT,
    updatedAt: BASE_CREATED_AT,
    ...overrides,
  };
}

describe("P0 Track B Protocol: Recurring Calendar Projection SSOT", () => {
  test("daily, weekdays, weekly, interval, cron, and legacy side-schedule-v1 rules match exact dates and never project onto past dates", () => {
    const todayKey = "2026-12-21"; // Monday

    const dailyTask = makeTask({
      id: "rec-daily",
      title: "每日早报",
      dateKey: "2026-12-22", // Ran today, advanced to tomorrow
      scheduledTime: "09:30",
      recurrence: { kind: "daily", times: ["09:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
    });

    const weekdaysTask = makeTask({
      id: "rec-weekdays",
      title: "交易日午盘巡检",
      dateKey: "2026-12-21",
      scheduledTime: "13:05",
      recurrence: { kind: "weekdays", times: ["13:05"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
    });

    const weeklyTask = makeTask({
      id: "rec-weekly",
      title: "周一周三五同步",
      dateKey: "2026-12-21",
      scheduledTime: "10:00",
      recurrence: { kind: "weekly", weekdays: [1, 3, 5], times: ["10:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
    });

    const intervalTask = makeTask({
      id: "rec-interval-3d",
      title: "每三天深度复盘",
      dateKey: "2026-12-21",
      scheduledTime: "20:00",
      recurrence: { kind: "interval", intervalDays: 3, times: ["20:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
    });

    const cronMonthEndTask = makeTask({
      id: "rec-cron-31",
      title: "月末31号盘点",
      dateKey: "2026-12-31",
      scheduledTime: "18:00",
      recurrence: { kind: "cron", cronExpr: "0 18 31 * *", times: ["18:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
    });

    const cronSunday7Task = makeTask({
      id: "rec-cron-sun7",
      title: "周日晚间总结",
      dateKey: "2026-12-27",
      scheduledTime: "21:00",
      recurrence: { kind: "cron", cronExpr: "0 21 * * 7", times: ["21:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
    });

    const legacyDailyTask = makeTask({
      id: "side-legacy-daily",
      title: "历史晚报任务",
      dateKey: "2026-12-21",
      scheduledTime: "21:00",
      trace: {
        messages: [
          {
            id: "side-schedule-v1:nonce1:480:1797858000000:0 21 * * *:sig001",
            role: "assistant",
            text: "每天21:00",
            ts: BASE_CREATED_AT,
          },
        ],
      },
    });

    // Past dates (< todayKey) NEVER match any recurring rule (0 ghost tasks)
    for (const pastDate of ["2026-12-20", "2026-12-17", "2026-01-01"]) {
      for (const task of [dailyTask, weekdaysTask, weeklyTask, intervalTask, cronMonthEndTask, legacyDailyTask]) {
        assert.equal(
          matchesRecurringTaskOnDate(task, pastDate, todayKey),
          false,
          `${task.id} must NEVER project onto past date ${pastDate}`,
        );
      }
    }

    // Daily matches today & every future day
    assert.equal(matchesRecurringTaskOnDate(dailyTask, "2026-12-21", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(dailyTask, "2026-12-25", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(dailyTask, "2027-01-01", todayKey), true);

    // Weekdays matches Mon-Fri (2026-12-21..25), skips Sat 12-26 & Sun 12-27, resumes Mon 12-28
    assert.equal(matchesRecurringTaskOnDate(weekdaysTask, "2026-12-21", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(weekdaysTask, "2026-12-25", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(weekdaysTask, "2026-12-26", todayKey), false);
    assert.equal(matchesRecurringTaskOnDate(weekdaysTask, "2026-12-27", todayKey), false);
    assert.equal(matchesRecurringTaskOnDate(weekdaysTask, "2026-12-28", todayKey), true);

    // Weekly Mon/Wed/Fri (`weekdays: [1, 3, 5]`)
    assert.equal(matchesRecurringTaskOnDate(weeklyTask, "2026-12-21", todayKey), true); // Mon
    assert.equal(matchesRecurringTaskOnDate(weeklyTask, "2026-12-22", todayKey), false); // Tue
    assert.equal(matchesRecurringTaskOnDate(weeklyTask, "2026-12-23", todayKey), true); // Wed
    assert.equal(matchesRecurringTaskOnDate(weeklyTask, "2026-12-24", todayKey), false); // Thu
    assert.equal(matchesRecurringTaskOnDate(weeklyTask, "2026-12-25", todayKey), true); // Fri

    // Interval every 3 days from 2026-12-21 -> 12-21, 12-24, 12-27, 12-30, 2027-01-02
    assert.equal(matchesRecurringTaskOnDate(intervalTask, "2026-12-21", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(intervalTask, "2026-12-22", todayKey), false);
    assert.equal(matchesRecurringTaskOnDate(intervalTask, "2026-12-23", todayKey), false);
    assert.equal(matchesRecurringTaskOnDate(intervalTask, "2026-12-24", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(intervalTask, "2026-12-30", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(intervalTask, "2027-01-02", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(intervalTask, "2027-01-01", todayKey), false);

    // Cron 31st of month & Sunday (dow=7)
    assert.equal(matchesRecurringTaskOnDate(cronMonthEndTask, "2026-12-31", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(cronMonthEndTask, "2027-01-31", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(cronMonthEndTask, "2027-02-28", todayKey), false);
    assert.equal(matchesRecurringTaskOnDate(cronSunday7Task, "2026-12-27", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(cronSunday7Task, "2027-01-03", todayKey), true);
    assert.equal(matchesRecurringTaskOnDate(cronSunday7Task, "2026-12-28", todayKey), false);

    // Legacy side-schedule-v1 daily cron matches future dates & counts as active daily
    assert.equal(isActiveRecurringTask(legacyDailyTask), true);
    assert.equal(isDailyRecurringTask(legacyDailyTask), true);
    assert.equal(matchesRecurringTaskOnDate(legacyDailyTask, "2026-12-24", todayKey), true);

    // Malformed cron never throws and cleanly returns false
    assert.equal(matchesCronDateKey("invalid cron", "2026-12-21"), false);
    assert.equal(matchesCronDateKey("99 9 * * *", "2026-12-21"), false);
    assert.equal(matchesCronDateKey("* * *", "2026-12-21"), false);
  });

  test("projectCalendarTasksForDate projects completed_today onto today, projected_future onto future dates, zero ghosts on past dates, and preserves real task id & fields", () => {
    const todayKey = "2026-12-21";
    const tasks: WorkspaceTask[] = [
      // 3 daily routines that already ran earlier today and rolled to tomorrow (2026-12-22)
      makeTask({
        id: "daily-0930",
        title: "每日早间待办与项目速览",
        dateKey: "2026-12-22",
        scheduledTime: "09:30",
        recurrence: { kind: "daily", times: ["09:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
        sourceRef: "preset:morning_briefing",
      }),
      makeTask({
        id: "daily-0940",
        title: "晨报：刷推特 + linux.do 热帖",
        dateKey: "2026-12-22",
        scheduledTime: "09:40",
        recurrence: { kind: "daily", times: ["09:40"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
      }),
      makeTask({
        id: "daily-1400",
        title: "订阅源与动态巡检",
        dateKey: "2026-12-22",
        scheduledTime: "14:00",
        recurrence: { kind: "daily", times: ["14:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
        sourceRef: "preset:rss_source_digest",
      }),
      // 2 daily routines still scheduled for tonight (2026-12-21)
      makeTask({
        id: "daily-2130",
        title: "晚报：刷推特 + linux.do 热帖",
        dateKey: "2026-12-21",
        scheduledTime: "21:30",
        recurrence: { kind: "daily", times: ["21:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
      }),
      makeTask({
        id: "daily-2230",
        title: "每日全盘复盘与记忆整理",
        dateKey: "2026-12-21",
        scheduledTime: "22:30",
        recurrence: { kind: "daily", times: ["22:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
        sourceRef: "preset:daily_memory_digest",
      }),
      // One-off assistant task on today (must NOT project to tomorrow/future!)
      makeTask({
        id: "once-today",
        title: "单次检查发版构建",
        dateKey: "2026-12-21",
        scheduledTime: "16:00",
      }),
      // Paused daily task on 12-21 (must NEVER project to 12-22+!)
      makeTask({
        id: "paused-daily",
        title: "已暂停的每日巡检",
        dateKey: "2026-12-21",
        scheduledTime: "11:00",
        recurrence: { kind: "daily", times: ["11:00"], paused: true, tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
      }),
      // Backlog task with recurrence (must NEVER project onto calendar dates!)
      makeTask({
        id: "backlog-rec",
        title: "待排期循环草稿",
        dateKey: "backlog",
        scheduledTime: "10:00",
        recurrence: { kind: "daily", times: ["10:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
      }),
      // Real historical task on 12-17
      makeTask({
        id: "past-real-1217",
        title: "12月17日已完成的一次性核查",
        dateKey: "2026-12-17",
        scheduledTime: "15:00",
        status: "done",
        executor: "human",
        triggerAssistant: false,
      }),
      // Future-starting daily task anchored on 12-25 (must NOT project onto 12-23/12-24 before start date!)
      makeTask({
        id: "future-start-1225",
        title: "圣诞后开启的每日简报",
        dateKey: "2026-12-25",
        scheduledTime: "08:00",
        recurrence: { kind: "daily", times: ["08:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
      }),
    ];

    // 1. Today (2026-12-21): all 5 daily tasks (3 completed_today + 2 scheduled) + once-today + paused-daily
    const todayProjected = projectCalendarTasksForDate(tasks, todayKey, todayKey);
    const byIdToday = new Map(todayProjected.map((t) => [t.id, t]));
    assert.equal(byIdToday.get("daily-0930")?.recurrenceProjection, "projected");
    assert.equal(byIdToday.get("daily-0930")?.occurrenceState, "completed_today");
    assert.equal(byIdToday.get("daily-0930")?.dateKey, "2026-12-22", "must preserve stored dateKey for next-run display & detail drawer");
    assert.equal(byIdToday.get("daily-0940")?.occurrenceState, "completed_today");
    assert.equal(byIdToday.get("daily-1400")?.occurrenceState, "completed_today");
    assert.equal(byIdToday.get("daily-2130")?.recurrenceProjection, "scheduled");
    assert.equal(byIdToday.get("daily-2130")?.occurrenceState, "scheduled");
    assert.equal(byIdToday.get("daily-2230")?.occurrenceState, "scheduled");
    assert.equal(byIdToday.get("once-today")?.occurrenceState, "scheduled");
    assert.equal(byIdToday.get("paused-daily")?.occurrenceState, "scheduled");
    assert.equal(byIdToday.has("backlog-rec"), false, "backlog task must never project onto today");
    assert.equal(byIdToday.has("past-real-1217"), false);
    assert.equal(
      byIdToday.has("future-start-1225"),
      false,
      "future-starting daily task without lastTriggeredAt must NEVER falsely project as completed_today on today",
    );

    // 2. Tomorrow (2026-12-22): all 5 daily tasks (3 scheduled + 2 projected_future), ZERO once-today / paused / backlog / future-start-1225
    const tomorrowProjected = projectCalendarTasksForDate(tasks, "2026-12-22", todayKey);
    const tomorrowIds = tomorrowProjected.map((t) => t.id).sort();
    assert.deepEqual(tomorrowIds, ["daily-0930", "daily-0940", "daily-1400", "daily-2130", "daily-2230"]);
    assert.equal(tomorrowProjected.find((t) => t.id === "daily-0930")?.occurrenceState, "scheduled");
    assert.equal(tomorrowProjected.find((t) => t.id === "daily-2130")?.occurrenceState, "projected_future");

    // 3. Future dates (2026-12-23, 2026-12-24): consistently show all 5 daily tasks as projected_future (not 12-25 task yet!)
    for (const futureDate of ["2026-12-23", "2026-12-24"]) {
      const futureRows = projectCalendarTasksForDate(tasks, futureDate, todayKey);
      assert.deepEqual(
        futureRows.map((t) => t.id).sort(),
        ["daily-0930", "daily-0940", "daily-1400", "daily-2130", "daily-2230"],
      );
      assert.equal(futureRows.every((t) => t.recurrenceProjection === "projected" && t.occurrenceState === "projected_future"), true);
    }

    // 4. On 2026-12-26: future-start-1225 NOW projects alongside the 5 daily tasks
    const dec26Rows = projectCalendarTasksForDate(tasks, "2026-12-26", todayKey);
    assert.equal(dec26Rows.some((t) => t.id === "future-start-1225" && t.occurrenceState === "projected_future"), true);

    // 5. Past dates (12-17 has ONLY real stored task; 12-18..12-20 have strictly 0 tasks — ZERO ghosts!)
    const dec17Rows = projectCalendarTasksForDate(tasks, "2026-12-17", todayKey);
    assert.deepEqual(dec17Rows.map((t) => t.id), ["past-real-1217"]);
    assert.equal(dec17Rows[0]!.recurrenceProjection, "scheduled");
    for (const emptyPast of ["2026-12-18", "2026-12-19", "2026-12-20"]) {
      assert.deepEqual(projectCalendarTasksForDate(tasks, emptyPast, todayKey), []);
    }

    // 6. Backlog strictly returns only backlog items
    assert.deepEqual(projectCalendarTasksForDate(tasks, "backlog", todayKey).map((t) => t.id), ["backlog-rec"]);

    // 7. Invalid dates return [] cleanly
    assert.deepEqual(projectCalendarTasksForDate(tasks, "2026-02-30", todayKey), []);
  });

  test("handles cross-month, cross-year, leap-year (Feb 29), excludeDates, skipNextDateKey, and skipPublicHolidays accurately", () => {
    // Leap year 2024: intervalDays=2 anchored on 2024-02-28 -> skips 02-29, hits 2024-03-01
    assert.equal(addCalendarDaysUtc("2024-02-28", 1), "2024-02-29");
    assert.equal(addCalendarDaysUtc("2024-02-28", 2), "2024-03-01");
    assert.equal(diffCalendarDaysUtc("2024-03-01", "2024-02-28"), 2);

    const leapInterval = makeTask({
      id: "leap-interval",
      dateKey: "2024-02-28",
      recurrence: { kind: "interval", intervalDays: 2, times: ["09:00"] },
    });
    assert.equal(matchesRecurringTaskOnDate(leapInterval, "2024-02-29", "2024-02-28"), false);
    assert.equal(matchesRecurringTaskOnDate(leapInterval, "2024-03-01", "2024-02-28"), true);

    // Cron strictly on leap day Feb 29 matches 2028-02-29 and rejects invalid 2026-02-29
    const leapDayCron = makeTask({
      id: "leap-cron",
      dateKey: "2024-02-29",
      recurrence: { kind: "cron", cronExpr: "0 9 29 2 *" },
    });
    assert.equal(matchesRecurringTaskOnDate(leapDayCron, "2028-02-29", "2026-12-21"), true);
    assert.equal(matchesRecurringTaskOnDate(leapDayCron, "2026-02-29", "2026-01-01"), false);

    // Cross-year + statutory holiday + excludeDates + skipNextDateKey
    const guardedDaily = makeTask({
      id: "guarded-daily",
      dateKey: "2026-12-30",
      scheduledTime: "09:30",
      recurrence: {
        kind: "daily",
        times: ["09:30"],
        skipPublicHolidays: true,
        excludeDates: ["2027-01-03"],
        skipNextDateKey: "2026-12-31",
      },
    });
    assert.equal(matchesRecurringTaskOnDate(guardedDaily, "2026-12-31", "2026-12-30"), false, "skipNextDateKey excluded");
    assert.equal(matchesRecurringTaskOnDate(guardedDaily, "2027-01-01", "2026-12-30"), false, "New Year holiday excluded");
    assert.equal(matchesRecurringTaskOnDate(guardedDaily, "2027-01-02", "2026-12-30"), true, "Jan 2 matches");
    assert.equal(matchesRecurringTaskOnDate(guardedDaily, "2027-01-03", "2026-12-30"), false, "excludeDates excluded");
    assert.equal(matchesRecurringTaskOnDate(guardedDaily, "2027-01-04", "2026-12-30"), true, "Jan 4 matches");
  });

  test("formats crisp occurrence badges and recurring-vs-one-off schedule mix summaries for Desktop & Mobile", () => {
    const todayKey = "2026-12-21";
    const ranToday = makeTask({
      id: "t-ran",
      dateKey: "2026-12-22",
      scheduledTime: "09:30",
      recurrence: { kind: "daily", times: ["09:30"] },
    });
    const pendingToday = makeTask({
      id: "t-pending",
      dateKey: "2026-12-21",
      scheduledTime: "22:30",
      recurrence: { kind: "daily", times: ["22:30"] },
    });
    const oneOff = makeTask({
      id: "t-once",
      dateKey: "2026-12-21",
      scheduledTime: "14:00",
    });
    const weeklyMon = makeTask({
      id: "t-weekly",
      dateKey: "2026-12-28",
      scheduledTime: "10:00",
      recurrence: { kind: "weekly", daysOfWeek: [1], times: ["10:00"] },
    });

    assert.deepEqual(
      formatProjectedTaskOccurrenceBadge(ranToday, todayKey, todayKey, "completed_today"),
      { state: "completed_today", label: "今日已执行（下次 明天 09:30）" },
    );
    assert.deepEqual(
      formatProjectedTaskOccurrenceBadge(weeklyMon, todayKey, todayKey, "completed_today"),
      { state: "completed_today", label: "今日已执行（下次 12/28 10:00）" },
    );
    assert.deepEqual(
      formatProjectedTaskOccurrenceBadge(pendingToday, todayKey, todayKey, "scheduled"),
      { state: "pending_today", label: "今日待执行" },
    );
    assert.deepEqual(
      formatProjectedTaskOccurrenceBadge(pendingToday, "2026-12-24", todayKey, "projected_future"),
      { state: "projected_future", label: "每日固定执行" },
    );
    assert.deepEqual(
      formatProjectedTaskOccurrenceBadge(oneOff, todayKey, todayKey, "scheduled"),
      { state: "one_off", label: "仅此一次 · 14:00 自动执行" },
    );

    const allDailyMix = summarizeAssistantScheduleMix([ranToday, pendingToday]);
    assert.equal(allDailyMix.dailyCount, 2);
    assert.equal(allDailyMix.oneOffCount, 0);
    assert.equal(allDailyMix.headerLabel, "每天自动 2 项");
    assert.equal(allDailyMix.focusLead, "每天固定运行 2 项");

    const mixedMix = summarizeAssistantScheduleMix([ranToday, pendingToday, oneOff]);
    assert.equal(mixedMix.dailyCount, 2);
    assert.equal(mixedMix.oneOffCount, 1);
    assert.equal(mixedMix.headerLabel, "每天自动 2 · 单次 1");
    assert.equal(mixedMix.focusLead, "每天固定运行 2 项 · 单次 1 项");

    const oneOffOnlyMix = summarizeAssistantScheduleMix([oneOff]);
    assert.equal(oneOffOnlyMix.headerLabel, "仅此一次 1 项");
  });

  test("[P1-2] future-starting recurring task (lastTriggeredAt unset) never falsely claims completed_today, while a weekly task that genuinely ran today (lastTriggeredAt > 0) does", () => {
    const todayKey = "2026-12-21"; // Monday
    const nextMondayKey = "2026-12-28";
    const followingMondayKey = "2027-01-04";

    const brandNewNextWeekDaily = makeTask({
      id: "new-future-daily-1228",
      title: "下周一生效的新每日巡检",
      dateKey: nextMondayKey,
      scheduledTime: "09:00",
      recurrence: { kind: "daily", times: ["09:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
    });

    const brandNewNextWeekWeekly = makeTask({
      id: "new-future-weekly-1228",
      title: "下周一生效的新每周复盘",
      dateKey: nextMondayKey,
      scheduledTime: "10:00",
      recurrence: { kind: "weekly", daysOfWeek: [1], times: ["10:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
    });

    const ranTodayWeekly = makeTask({
      id: "ran-today-weekly-mon",
      title: "每周一例会汇总（今日已跑完顺延下周一）",
      dateKey: nextMondayKey,
      scheduledTime: "10:30",
      lastTriggeredAt: Date.parse("2026-12-21T10:30:05+08:00"),
      recurrence: { kind: "weekly", daysOfWeek: [1], times: ["10:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET },
    });

    const all = [brandNewNextWeekDaily, brandNewNextWeekWeekly, ranTodayWeekly];

    // 1. Today (2026-12-21): ONLY ranTodayWeekly carries over as completed_today; brand-new 12-28 tasks MUST NOT appear!
    const todayRows = projectCalendarTasksForDate(all, todayKey, todayKey);
    assert.deepEqual(todayRows.map((t) => t.id), ["ran-today-weekly-mon"]);
    assert.equal(todayRows[0]!.occurrenceState, "completed_today");
    assert.deepEqual(
      formatProjectedTaskOccurrenceBadge(todayRows[0]!, todayKey, todayKey, todayRows[0]!.occurrenceState),
      { state: "completed_today", label: "今日已执行（下次 12/28 10:30）" },
    );

    // 2. Intermediate days (2026-12-22..2026-12-27): strictly 0 premature projections!
    for (const midDate of ["2026-12-22", "2026-12-23", "2026-12-25", "2026-12-27"]) {
      assert.deepEqual(
        projectCalendarTasksForDate(all, midDate, todayKey),
        [],
        `intermediate date ${midDate} before 12-28 must have 0 premature projections`,
      );
    }

    // 3. On start date 2026-12-28: all 3 appear as scheduled
    const startRows = projectCalendarTasksForDate(all, nextMondayKey, todayKey);
    assert.deepEqual(
      startRows.map((t) => t.id).sort(),
      ["new-future-daily-1228", "new-future-weekly-1228", "ran-today-weekly-mon"],
    );
    assert.equal(startRows.every((t) => t.recurrenceProjection === "scheduled" && t.occurrenceState === "scheduled"), true);

    // 4. On 2026-12-29: daily projects; weekly Mondays wait until 2027-01-04
    const dec29Rows = projectCalendarTasksForDate(all, "2026-12-29", todayKey);
    assert.deepEqual(dec29Rows.map((t) => t.id), ["new-future-daily-1228"]);
    assert.equal(dec29Rows[0]!.occurrenceState, "projected_future");

    const jan4Rows = projectCalendarTasksForDate(all, followingMondayKey, todayKey);
    assert.deepEqual(
      jan4Rows.map((t) => t.id).sort(),
      ["new-future-daily-1228", "new-future-weekly-1228", "ran-today-weekly-mon"],
    );
    assert.equal(jan4Rows.every((t) => t.occurrenceState === "projected_future"), true);
  });
});
