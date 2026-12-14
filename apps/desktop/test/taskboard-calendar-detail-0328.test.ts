import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, test } from "node:test";
import ts from "typescript";
import {
  addDaysToDateKey,
  createTaskCard,
  deleteTaskCard,
  moveTaskCard,
  recordTaskExecutionResult,
  taskBoardStore,
  updateTaskCard,
  type TaskCard,
} from "../src/lib/taskBoardStore.ts";
import {
  computeDetailSavePlan,
  createDetailDraft,
  editDetailDraftField,
} from "../src/lib/taskSyncUi.ts";
import {
  CYCLE_NEXT_STATUS,
  STATUS_ORDER,
  TOGGLE_DONE_STATUS,
  buildAgendaGroups,
  buildTaskTimelineEntries,
  computeNextMondayKey,
  computeQuickRescheduleTargets,
  countByFilter,
  filterTasks,
  sortTasksForDay,
  summarizeDayDensity,
} from "../src/components/taskboard/calendarUtils.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: url,
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

function makeTask(overrides: Partial<TaskCard> = {}): TaskCard {
  const now = 1_797_256_800_000;
  return {
    id: overrides.id ?? "task-sample",
    title: overrides.title ?? "示例任务",
    dateKey: overrides.dateKey ?? "2026-12-14",
    status: overrides.status ?? "todo",
    priority: overrides.priority ?? "p1",
    source: overrides.source ?? "manual",
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    ...overrides,
  };
}

describe("Task Calendar 0328: Pure Calendar, Filter, Sort, Reschedule & Timeline Logic", () => {
  test("computeNextMondayKey and quick reschedule targets are exact across every weekday and leap/year boundaries", () => {
    // 2026-12-14 is Monday -> next Monday is 2026-12-21 (+7 days)
    assert.equal(computeNextMondayKey("2026-12-14"), "2026-12-21");
    // 2026-12-15 is Tuesday -> next Monday is 2026-12-21 (+6 days)
    assert.equal(computeNextMondayKey("2026-12-15"), "2026-12-21");
    // 2026-12-19 is Saturday -> next Monday is 2026-12-21 (+2 days)
    assert.equal(computeNextMondayKey("2026-12-19"), "2026-12-21");
    // 2026-12-20 is Sunday -> next Monday is 2026-12-21 (+1 day)
    assert.equal(computeNextMondayKey("2026-12-20"), "2026-12-21");
    // Leap year boundary: 2024-02-29 is Thursday -> next Monday is 2024-03-04
    assert.equal(computeNextMondayKey("2024-02-29"), "2024-03-04");
    // Year boundary: 2026-12-31 is Thursday -> next Monday is 2027-01-04
    assert.equal(computeNextMondayKey("2026-12-31"), "2027-01-04");

    const targets = computeQuickRescheduleTargets("2026-12-14");
    assert.deepEqual(
      targets.map((t) => [t.id, t.dateKey]),
      [
        ["today", "2026-12-14"],
        ["tomorrow", "2026-12-15"],
        ["next-monday", "2026-12-21"],
        ["next-week", "2026-12-21"],
        ["backlog", "backlog"],
      ],
    );
  });

  test("filterTasks, countByFilter, sortTasksForDay, and summarizeDayDensity stay strictly deterministic", () => {
    const tasks: TaskCard[] = [
      makeTask({ id: "t-done", title: "已完成旧任务", dateKey: "2026-12-14", status: "done", priority: "p0", scheduledTime: "08:00" }),
      makeTask({ id: "t-late", title: "下午会议", dateKey: "2026-12-14", status: "todo", priority: "p1", scheduledTime: "15:00-16:00", triggerAssistant: true }),
      makeTask({ id: "t-early", title: "晨会同步", dateKey: "2026-12-14", status: "doing", priority: "p2", scheduledTime: "09:30" }),
      makeTask({ id: "t-p0", title: "紧急热修复", dateKey: "2026-12-14", status: "todo", priority: "p0", goal: "恢复登录链路" }),
      makeTask({ id: "t-backlog", title: "调研插件系统", dateKey: "backlog", status: "todo", priority: "p2", notes: "Markdown 文档整理" }),
    ];

    assert.deepEqual(countByFilter(tasks), { all: 5, scheduled: 4, pending: 4, done: 1 });
    assert.equal(filterTasks(tasks, "scheduled").length, 4);
    assert.equal(filterTasks(tasks, "pending").length, 4);
    assert.equal(filterTasks(tasks, "done").map((t) => t.id).join(","), "t-done");
    assert.equal(filterTasks(tasks, "all", "markdown").map((t) => t.id).join(","), "t-backlog");
    assert.equal(filterTasks(tasks, "all", "登录链路").map((t) => t.id).join(","), "t-p0");

    const dayOnly = tasks.filter((t) => t.dateKey === "2026-12-14");
    const sorted = sortTasksForDay(dayOnly);
    assert.deepEqual(
      sorted.map((t) => t.id),
      ["t-early", "t-late", "t-p0", "t-done"],
      "incomplete timed tasks in chronological order -> untimed by priority -> completed last",
    );

    assert.deepEqual(summarizeDayDensity(dayOnly), {
      total: 4,
      done: 1,
      pending: 3,
      p0Pending: 1,
      timedCount: 3,
      autoWakeCount: 1,
    });
  });

  test("buildAgendaGroups separates overdue incomplete tasks, today, upcoming, backlog, and past completed records", () => {
    const today = "2026-12-14";
    const tasks: TaskCard[] = [
      makeTask({ id: "overdue-1", title: "昨日遗留", dateKey: "2026-12-13", status: "doing", priority: "p0" }),
      makeTask({ id: "past-done", title: "上周已完成", dateKey: "2026-12-10", status: "done", priority: "p1" }),
      makeTask({ id: "today-1", title: "今日安排", dateKey: today, status: "todo", priority: "p1", scheduledTime: "10:00" }),
      makeTask({ id: "tmrw-1", title: "明日安排", dateKey: "2026-12-15", status: "review", priority: "p1" }),
      makeTask({ id: "backlog-1", title: "待排期想法", dateKey: "backlog", status: "todo", priority: "p2" }),
    ];

    const groups = buildAgendaGroups(tasks, today);
    assert.deepEqual(
      groups.map((g) => g.kind),
      ["overdue", "today", "upcoming", "backlog", "past"],
    );
    assert.deepEqual(groups[0]!.tasks.map((t) => t.id), ["overdue-1"]);
    assert.equal(groups[0]!.heading, "已逾期");
    assert.equal(groups[1]!.heading, "今天");
    assert.equal(groups[2]!.heading, "明天");
    assert.equal(groups[3]!.heading, "待排期");
    assert.deepEqual(groups[4]!.tasks.map((t) => t.id), ["past-done"]);
  });

  test("buildTaskTimelineEntries builds chronological AI trace timeline including lastTriggeredAt, dispatch, and messages", () => {
    const t = makeTask({
      id: "trace-1",
      title: "巡检脚本",
      scheduledTime: "09:30",
      lastTriggeredAt: 1_797_240_600_000,
      dispatchedAt: 1_797_240_610_000,
      assigneeLabel: "Ops Agent",
      trace: {
        messages: [
          { id: "m-2", role: "result", text: "巡检通过，0 异常", ts: 1_797_240_700_000 },
          { id: "m-1", role: "assistant", text: "已收到定时唤醒，开始检查", ts: 1_797_240_605_000 },
        ],
        executionResult: "全部检查通过",
      },
    });
    const timeline = buildTaskTimelineEntries(t);
    assert.deepEqual(
      timeline.map((e) => e.kind),
      ["trigger", "assistant", "dispatch", "result"],
    );
    assert.match(timeline[0]!.text, /09:30/);
    assert.match(timeline[2]!.text, /Ops Agent/);

    // When an explicit hrp trace message exists, dispatchedAt is not duplicated
    const withHrp = makeTask({
      dispatchedAt: 1_797_240_610_000,
      trace: {
        messages: [{ id: "m-hrp", role: "hrp", text: "HRP 派发详情", ts: 1_797_240_610_000 }],
      },
    });
    const hrpTimeline = buildTaskTimelineEntries(withHrp);
    assert.equal(hrpTimeline.length, 1);
    assert.equal(hrpTimeline[0]!.kind, "hrp");
  });

  test("status cycling, completion toggle, rescheduling, and detail editing stay consistent in store", () => {
    // Full 4-state cycle covers every status cleanly
    let cur = STATUS_ORDER[0]!;
    const visited = [cur];
    for (let i = 0; i < STATUS_ORDER.length; i += 1) {
      cur = CYCLE_NEXT_STATUS[cur];
      visited.push(cur);
    }
    assert.deepEqual(visited, ["todo", "doing", "review", "done", "todo"]);
    assert.equal(TOGGLE_DONE_STATUS.todo, "done");
    assert.equal(TOGGLE_DONE_STATUS.doing, "done");
    assert.equal(TOGGLE_DONE_STATUS.review, "done");
    assert.equal(TOGGLE_DONE_STATUS.done, "todo");

    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    const today = "2026-12-14";
    const tomorrow = addDaysToDateKey(today, 1);

    const created = createTaskCard({
      title: "初版标题",
      goal: "初版目标",
      notes: "## 清单\n- 项目一\n- 项目二",
      dateKey: today,
      scheduledTime: "10:00-11:00",
      triggerAssistant: true,
      priority: "p0",
    });
    assert.equal(created.triggerAssistant, true);

    // Quick reschedule to tomorrow preserves triggerAssistant & updates dateKey
    const movedTomorrow = moveTaskCard(created.id, { dateKey: tomorrow });
    assert.equal(movedTomorrow?.dateKey, tomorrow);
    assert.equal(movedTomorrow?.triggerAssistant, true);

    // Reschedule to backlog disarms wake & clears unfireable time
    const movedBacklog = moveTaskCard(created.id, { dateKey: "backlog" });
    assert.equal(movedBacklog?.dateKey, "backlog");
    assert.equal(movedBacklog?.triggerAssistant, undefined);

    // Editable title + detail draft save (goal, notes, executionResult)
    const renamed = updateTaskCard(created.id, { title: "修订后的清晰标题", priority: "p1", status: "review" });
    assert.equal(renamed?.title, "修订后的清晰标题");
    assert.equal(renamed?.priority, "p1");
    assert.equal(renamed?.status, "review");

    let draft = createDetailDraft(renamed!);
    draft = editDetailDraftField(draft, "notes", "## 更新清单\n- 已补充测试");
    draft = editDetailDraftField(draft, "executionResult", "已完成 Markdown 渲染验证");
    const plan = computeDetailSavePlan(draft, renamed!);
    assert.deepEqual(plan.blockedByConcurrentFields, []);
    assert.equal(plan.hasCardPatch, true);
    assert.equal(plan.cardPatch.notes, "## 更新清单\n- 已补充测试");
    assert.equal(plan.executionResultUpdate, "已完成 Markdown 渲染验证");

    updateTaskCard(created.id, plan.cardPatch);
    const withRes = recordTaskExecutionResult(created.id, plan.executionResultUpdate!);
    assert.equal(withRes?.trace?.executionResult, "已完成 Markdown 渲染验证");

    deleteTaskCard(created.id);
    assert.equal(taskBoardStore.get().tasks.length, 0);
  });
});

describe("Task Calendar 0328: Agenda & Row SSR Rendering and Strict UI Guardrails", () => {
  test("TaskAgendaView renders overdue, today, backlog, and filtered empty states cleanly", async () => {
    const { TaskAgendaView } = await import("../src/components/taskboard/TaskAgendaView.tsx");
    const today = "2026-12-14";
    const sampleTasks: TaskCard[] = [
      makeTask({ id: "ag-over", title: "处理逾期工单", dateKey: "2026-12-13", status: "doing", priority: "p0" }),
      makeTask({
        id: "ag-today",
        title: "日历详情交互验收",
        goal: "月/周/日程视图与抽屉详情全部通过",
        dateKey: today,
        scheduledTime: "14:00-15:00",
        triggerAssistant: true,
        status: "todo",
        priority: "p1",
        source: "assistant",
      }),
      makeTask({ id: "ag-back", title: "待排期优化项", dateKey: "backlog", status: "todo", priority: "p2" }),
    ];

    const html = renderToStaticMarkup(
      createElement(TaskAgendaView, {
        tasks: sampleTasks,
        todayKey: today,
        selectedTaskId: "ag-today",
        agentByKey: new Map(),
        isDemo: true,
        hasActiveFilter: false,
        onSelectTask: () => {},
        onStatusChange: () => {},
        onReschedule: () => {},
        onCreateOnDate: () => {},
        onClearFilter: () => {},
      }),
    );

    assert.match(html, /data-testid="task-agenda-view"/);
    assert.match(html, /data-testid="task-agenda-group-overdue"/);
    assert.match(html, /data-testid="task-agenda-move-overdue-today"/);
    assert.match(html, /data-testid="task-agenda-group-date:2026-12-14"/);
    assert.match(html, /data-testid="task-agenda-group-backlog"/);
    assert.match(html, /data-testid="task-status-cycle-ag-today"/);
    assert.match(html, /data-testid="task-resched-ag-today"/);
    assert.match(html, /14:00-15:00/);
    assert.doesNotMatch(html, EMOJI_RE);
    assert.doesNotMatch(html, /\bP2P\b/i);

    const emptyHtml = renderToStaticMarkup(
      createElement(TaskAgendaView, {
        tasks: [],
        todayKey: today,
        selectedTaskId: null,
        agentByKey: new Map(),
        isDemo: true,
        hasActiveFilter: true,
        onSelectTask: () => {},
        onStatusChange: () => {},
        onReschedule: () => {},
        onCreateOnDate: () => {},
        onClearFilter: () => {},
      }),
    );
    assert.match(emptyHtml, /当前筛选条件下没有任务/);
    assert.match(emptyHtml, /重置筛选/);
  });

  test("all Task Calendar & Task Detail sources obey zero native controls, zero emoji, zero P2P, zero green dots, and complete drawer/view contracts", () => {
    const tsxFiles = [
      "src/views/TaskBoardView.tsx",
      "src/components/taskboard/calendarUtils.ts",
      "src/components/taskboard/MiniDatePicker.tsx",
      "src/components/taskboard/TaskRowCard.tsx",
      "src/components/taskboard/TaskAgendaView.tsx",
      "src/components/taskboard/TaskDetailDrawer.tsx",
    ];

    for (const rel of tsxFiles) {
      const src = readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");
      assert.doesNotMatch(src, /<(?:select|option)\b/, `${rel} must not use native <select>/<option>`);
      assert.doesNotMatch(
        src,
        /<input\b[^>]*\btype\s*=\s*["'](?:checkbox|radio|range|color|date)["']/,
        `${rel} must not use native checkbox/radio/range/color/date inputs`,
      );
      assert.doesNotMatch(src, /\bwindow\.(?:confirm|alert|prompt)\s*\(/, `${rel} must not use native browser dialogs`);
      assert.doesNotMatch(src, EMOJI_RE, `${rel} must not contain emojis`);
      assert.doesNotMatch(src, /\bP2P\b/i, `${rel} must not contain P2P copy`);
    }

    const viewSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/TaskBoardView.tsx"), "utf8");
    assert.match(viewSrc, /data-testid="task-board-view-month"/);
    assert.match(viewSrc, /data-testid="task-board-view-week"/);
    assert.match(viewSrc, /data-testid="task-board-view-agenda"/);
    assert.match(viewSrc, /task-month-cell-add-/);
    assert.match(viewSrc, /task-filter-/);
    assert.match(viewSrc, /data-testid="task-board-search"/);
    // Primary view switcher & New button MUST sit inside tb-head-left (before tb-head-right) so top-right floating PiPs never occlude them
    const headRightPos = viewSrc.indexOf('className="tb-head-right"');
    const weekTabPos = viewSrc.indexOf('data-testid="task-board-view-week"');
    const newBtnPos = viewSrc.indexOf('data-testid="task-board-new-btn"');
    assert.ok(weekTabPos > 0 && newBtnPos > 0 && headRightPos > newBtnPos, "view switcher and New button must sit left of tb-head-right to avoid PiP occlusion");

    const drawerSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/taskboard/TaskDetailDrawer.tsx"), "utf8");
    assert.match(drawerSrc, /data-testid="task-detail-drawer"/);
    assert.match(drawerSrc, /data-testid="task-detail-title"/);
    assert.match(drawerSrc, /data-testid="task-detail-status-group"/);
    assert.match(drawerSrc, /data-testid="task-detail-priority-group"/);
    assert.match(drawerSrc, /data-testid="task-detail-source-badge"/);
    assert.match(drawerSrc, /data-testid="task-detail-notes-rendered"/);
    assert.match(drawerSrc, /RichMarkdown/);
    assert.match(drawerSrc, /data-testid="task-detail-trace-timeline"/);
    assert.match(drawerSrc, /data-testid="task-detail-meta-footer"/);
    assert.match(drawerSrc, /data-testid="task-detail-copy-id"/);
    assert.match(drawerSrc, /data-testid="task-delete-confirm-modal"/);
    assert.match(drawerSrc, /data-testid="task-unsaved-confirm-modal"/);

    const css = readFileSync(resolve(DESKTOP_ROOT, "src/styles/task-board.css"), "utf8");
    assert.doesNotMatch(css, /:has\(/, "task-board.css must not use :has()");
    assert.doesNotMatch(
      css,
      /--mint-text|--mint-soft|#15803d|#16a34a|#10b981|#22c55e/i,
      "task-board.css must not use bright green status colors/dots",
    );
    assert.doesNotMatch(
      css,
      /#(?:fff|ffffff|000|000000|ef4444|3b82f6)\b/i,
      "task-board.css must use design tokens instead of hardcoded raw hex colors",
    );
    assert.doesNotMatch(
      css,
      /\.tb-trace-msg-txt[\s\S]{0,160}max-height:\s*54px/,
      "AI trace messages must not be blindly clipped at 54px",
    );
    assert.match(css, /\.pk-dialog\.tb-detail-sheet\s*\{/);
    assert.match(css, /\.tb-timeline-list\s*\{/);
  });
});
