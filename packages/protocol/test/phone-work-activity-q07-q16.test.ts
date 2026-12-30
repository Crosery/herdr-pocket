import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AssistantItem, Device, WorkspaceState } from "../src/index.ts";
import {
  buildTaskFromWorkEntry,
  isWorkEntryImported,
  workActivity,
  workEntryTaskRef,
  type ActivityContext,
  type WorkEntry,
} from "../src/phoneWorkActivity.ts";

const host: Device = { id: "h1", name: "工作站", kind: "host", online: true, createdAt: 1, lastSeenAt: 100 };
const viewer: Device = { id: "v1", name: "随身端", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 100 };

function makeCtx(): ActivityContext {
  return {
    server: "https://pocket.example.com",
    deviceId: viewer.id,
    self: viewer,
    hasSnapshot: true,
    link: "online",
    devices: { h1: host },
    agents: { h1: [] },
  };
}

describe("Q07/Q16 protocol phoneWorkActivity full-text notices & task conversion", () => {
  test("projects actionable task reminder notices with complete details fullText without dropping them", () => {
    const noticeItem: AssistantItem = {
      id: "item-eth",
      ts: 1_767_100_000_000,
      role: "notice",
      text: "校对发现目录与正文的三处标题不同，请决定以哪份为准。\n需要看完整的执行记录",
      notice: {
        id: "notice-eth",
        ts: 1_767_100_000_000,
        kind: "reminder",
        title: "核对待办乙",
        body: "校对发现目录与正文的三处标题不同，请决定以哪份为准。",
        details: "需要看完整的执行记录",
        taskId: "task-one",
        incidentKey: "case-eth",
        verdict: "decide",
        urgent: true,
      },
    };
    const passiveReminder: AssistantItem = {
      id: "item-plain",
      ts: 1_767_100_000_100,
      role: "notice",
      text: "喝水提醒",
      notice: {
        id: "notice-plain",
        ts: 1_767_100_000_100,
        kind: "reminder",
        title: "喝水",
        body: "喝水提醒",
      },
    };

    const rows: WorkEntry[] = [];
    workActivity(
      { context: makeCtx(), assistantName: "小羊", items: [noticeItem, passiveReminder] },
      (row) => rows.push(row),
    );

    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.title, "核对待办乙");
    assert.equal(row.status, "等待处理");
    assert.equal(row.detail, "校对发现目录与正文的三处标题不同，请决定以哪份为准。");
    assert.equal(
      row.fullText,
      "校对发现目录与正文的三处标题不同，请决定以哪份为准。\n\n需要看完整的执行记录",
    );
    assert.equal(row.noticeId, "notice-eth");
    assert.equal(row.taskId, "task-one");
    assert.equal(row.incidentKey, "case-eth");
    assert.equal(row.acknowledged, undefined);
  });

  test("buildTaskFromWorkEntry preserves fullText and isWorkEntryImported enforces deterministic idempotency", () => {
    const entry: WorkEntry = {
      id: "notice:n-42",
      at: 1_767_100_000_000,
      category: "work",
      title: "核对待办乙",
      status: "等待处理",
      source: "小羊",
      detail: "目录与正文有三处差异",
      fullText: "目录与正文有三处差异\n\n完整记录：第 2、5、9 节标题需统一。",
      noticeId: "n-42",
    };

    const task = buildTaskFromWorkEntry(entry, "2026-12-30", 1_767_100_000_500);
    assert.equal(task.executor, "human");
    assert.equal(task.source, "assistant");
    assert.equal(task.sourceRef, workEntryTaskRef(entry));
    assert.match(task.notes ?? "", /完整记录：第 2、5、9 节标题需统一/);
    assert.equal(isWorkEntryImported(entry, {}), false);

    const workspace: WorkspaceState["entries"] = {
      [`task:${task.id}`]: {
        kind: "task",
        id: task.id,
        version: 1,
        savedAt: 1_767_100_000_600,
        mutation: "m1",
        value: task,
      },
    };
    assert.equal(isWorkEntryImported(entry, workspace), true);
    assert.equal(isWorkEntryImported(entry, undefined, [task]), true);
    // Unconfirmed dirty writes must not count as confirmed in workspace mode
    const dirtyWorkspace: WorkspaceState["entries"] = {
      [`task:${task.id}`]: {
        kind: "task",
        id: task.id,
        version: 1,
        savedAt: 1_767_100_000_600,
        mutation: "m1",
        dirty: "pending",
        value: task,
      },
    };
    assert.equal(isWorkEntryImported(entry, dirtyWorkspace), false);
  });
});
