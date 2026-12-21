/**
 * Permanent P0 Mobile Real React Render & State-Flow Acceptance Suite (v0.3.46-beta.2 Track 10):
 * - Compiles and renders the REAL `<TaskDetailSheet />` & `<MobileTaskCompletionReceiptCard />`
 *   components from `MobileCalendarTab.tsx` via `react-dom/server` `renderToStaticMarkup`
 * - Exercises real `applyWorkspaceTaskPatch` & `toggleTaskDoneStatus` from `mobileCalendar.ts`
 * - Verifies:
 *   1. `done` state renders「自动核销回执」with source computer name, session title, and summary
 *      ONCE (deduplicating redundant executionResult / trace messages)
 *   2. Reopening via `applyWorkspaceTaskPatch(task, { status: toggleTaskDoneStatus(task.status) })`
 *      or explicit `doing` / `review` clears `trace.completionReceipt` cleanly
 *   3. Re-rendering `<TaskDetailSheet />` & `<MobileTaskCompletionReceiptCard />` after reopen
 *      immediately drops「自动核销回执」with zero residual badge/card
 *   4. UI fail-safe gate hides「自动核销回执」whenever `task.status !== "done"` even if a stale
 *      `trace.completionReceipt` object is still attached
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { WorkspaceTask } from "@herdr-pocket/protocol";
import {
  loadMobileCalendarHelpers,
  renderMobileCompletionReceiptCardHtml,
  renderMobileTaskDetailSheetHtml,
} from "./_t10ReceiptRenderHelper.mjs";

const COMPLETED_AT = Date.parse("2026-12-21T10:30:00+08:00");
const SUMMARY_TEXT = "微信扫码和 4 座桥都修完通过测试发布了";

function makeDoneTask(): WorkspaceTask {
  return {
    id: "mob-task-im",
    title: "补齐五大 IM 扫码与双向运行桥",
    goal: "打通扫码登录与双向运行桥",
    dateKey: "2026-12-21",
    status: "done",
    priority: "p0",
    source: "manual",
    createdAt: COMPLETED_AT - 60_000,
    updatedAt: COMPLETED_AT,
    trace: {
      sessionSnapshot: {
        agentKey: "mac/hc:social",
        title: "social-bridge-track",
        harness: "codex",
        deviceId: "mac",
        deviceName: "MacBook",
        capturedAt: COMPLETED_AT,
      },
      completionReceipt: {
        sourceKind: "agent_session",
        deviceId: "mac",
        deviceName: "MacBook",
        agentKey: "mac/hc:social",
        sessionTitle: "social-bridge-track",
        summary: SUMMARY_TEXT,
        completedAt: COMPLETED_AT,
      },
      executionResult: `自动核销 · 来自「MacBook / social-bridge-track」：${SUMMARY_TEXT}`,
      messages: [
        {
          id: "tm-1",
          role: "assistant",
          text: `自动核销 · 来自「MacBook / social-bridge-track」：${SUMMARY_TEXT}`,
          ts: COMPLETED_AT,
        },
      ],
    },
  };
}

describe("P0 Track 10 Mobile UI: Real <TaskDetailSheet /> & <MobileTaskCompletionReceiptCard /> Render, Deduplication & Reopen Clearing", () => {
  test("applyWorkspaceTaskPatch clears stale completionReceipt whenever a done task is reopened to todo, doing, or review", async () => {
    const { applyWorkspaceTaskPatch, toggleTaskDoneStatus } = await loadMobileCalendarHelpers();

    const doneTask = makeDoneTask();
    assert.ok(doneTask.trace?.completionReceipt);

    // 1) Quick toggle done -> todo
    const nextStatus = toggleTaskDoneStatus(doneTask.status);
    assert.equal(nextStatus, "todo");
    const reopenedTodo = applyWorkspaceTaskPatch(doneTask, { status: nextStatus }, COMPLETED_AT + 5_000);
    assert.equal(reopenedTodo.status, "todo");
    assert.equal(reopenedTodo.trace?.completionReceipt, undefined);
    assert.equal(reopenedTodo.trace?.messages.length, 1);
    assert.equal(reopenedTodo.trace?.sessionSnapshot?.deviceName, "MacBook");

    // 2) Reopening to doing / review also clears completionReceipt
    for (const status of ["doing", "review"] as const) {
      const reopened = applyWorkspaceTaskPatch(doneTask, { status }, COMPLETED_AT + 10_000);
      assert.equal(reopened.status, status);
      assert.equal(reopened.trace?.completionReceipt, undefined);
    }

    // 3) Non-reopen edit while still done preserves completionReceipt
    const editedWhileDone = applyWorkspaceTaskPatch(doneTask, { notes: "补充验收说明" }, COMPLETED_AT + 15_000);
    assert.equal(editedWhileDone.status, "done");
    assert.equal(editedWhileDone.trace?.completionReceipt?.deviceName, "MacBook");
  });

  test("real compiled <TaskDetailSheet /> & <MobileTaskCompletionReceiptCard /> render deduplicated 自动核销回执 when done and immediately hide it on reopen or non-done status", async () => {
    const { applyWorkspaceTaskPatch, toggleTaskDoneStatus } = await loadMobileCalendarHelpers();
    const doneTask = makeDoneTask();

    // 1) Done task renders real receipt card with source computer, session title, and summary ONCE (P1-4 dedup!)
    const doneCardHtml = await renderMobileCompletionReceiptCardHtml(doneTask);
    assert.match(doneCardHtml, /data-testid="mobile-task-completion-receipt"/);
    assert.match(doneCardHtml, /自动核销回执/);
    assert.match(doneCardHtml, /MacBook \/ social-bridge-track/);
    assert.match(doneCardHtml, /微信扫码和 4 座桥都修完通过测试发布了/);

    const doneSheetHtml = await renderMobileTaskDetailSheetHtml({
      visible: true,
      task: doneTask,
      todayKey: "2026-12-21",
      onDismiss: () => {},
      onDeleted: () => {},
      onError: () => {},
    });
    assert.match(doneSheetHtml, /data-testid="mobile-task-completion-receipt"/);
    assert.match(doneSheetHtml, /自动核销回执/);
    assert.match(doneSheetHtml, /MacBook \/ social-bridge-track/);
    assert.equal(
      doneSheetHtml.split(SUMMARY_TEXT).length - 1,
      1,
      "P1-4: completion receipt summary must appear ONCE in mobile TaskDetailSheet, not triple-stacked",
    );

    // 2) Reopen via real applyWorkspaceTaskPatch -> receipt disappears cleanly from rendered sheet
    const reopenedTask = applyWorkspaceTaskPatch(
      doneTask,
      { status: toggleTaskDoneStatus(doneTask.status) },
      COMPLETED_AT + 5_000,
    );
    const reopenedSheetHtml = await renderMobileTaskDetailSheetHtml({
      visible: true,
      task: reopenedTask,
      todayKey: "2026-12-21",
      onDismiss: () => {},
      onDeleted: () => {},
      onError: () => {},
    });
    assert.doesNotMatch(reopenedSheetHtml, /mobile-task-completion-receipt/);
    assert.doesNotMatch(reopenedSheetHtml, /自动核销回执/);

    // 3) UI fail-safe: even if a non-done task still carries a stale completionReceipt object,
    //    BOTH <MobileTaskCompletionReceiptCard /> and <TaskDetailSheet /> render zero receipt markup!
    for (const nonDoneStatus of ["todo", "doing", "review"] as const) {
      const staleTask: WorkspaceTask = { ...doneTask, status: nonDoneStatus };
      const cardHtml = await renderMobileCompletionReceiptCardHtml(staleTask);
      assert.equal(cardHtml, "", `status=${nonDoneStatus} must render empty receipt card`);

      const sheetHtml = await renderMobileTaskDetailSheetHtml({
        visible: true,
        task: staleTask,
        todayKey: "2026-12-21",
        onDismiss: () => {},
        onDeleted: () => {},
        onError: () => {},
      });
      assert.doesNotMatch(
        sheetHtml,
        /mobile-task-completion-receipt/,
        `status=${nonDoneStatus} must hide completion receipt block in TaskDetailSheet`,
      );
      assert.doesNotMatch(
        sheetHtml,
        /自动核销回执/,
        `status=${nonDoneStatus} must not display 自动核销回执 label`,
      );
    }

    // 4) Fallback label when deviceName is omitted
    const noDeviceTask: WorkspaceTask = {
      ...doneTask,
      trace: {
        messages: [],
        completionReceipt: {
          sourceKind: "agent_session",
          summary: "云端异步会话已完成构建与校验",
          completedAt: COMPLETED_AT,
        },
      },
    };
    const noDeviceHtml = await renderMobileCompletionReceiptCardHtml(noDeviceTask);
    assert.match(noDeviceHtml, /在线会话/);
    assert.match(noDeviceHtml, /云端异步会话已完成构建与校验/);
  });
});
