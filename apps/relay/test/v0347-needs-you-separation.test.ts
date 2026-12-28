import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { AssistantItem, Notice, NoticeVerdict } from "@herdr-pocket/protocol";
import { buildNeedsYouOverview } from "../src/assistant/botCollaborationRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";

function inbox(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const projects = new ProjectBotStore(db);
  const items: AssistantItem[] = [];
  // Keep the same clock for all events: timeline order, not timestamps, decides which run is current.
  const ts = Date.UTC(2026, 0, 1);
  const push = (taskId: string, verdict?: NoticeVerdict, patch?: Partial<Notice>) => {
    const id = `${taskId}:${items.length}`;
    const notice: Notice = { id, ts, taskId, kind: "reminder", title: "例行检查", body: "检查结果", verdict, triageTier: 1, ...patch };
    const item: AssistantItem = { id: `item-${id}`, ts, role: "notice", text: notice.body, notice };
    items.push(item);
    return item;
  };
  return { push, read: () => buildNeedsYouOverview(projects, { items: () => items }, ts) };
}

test("routine calendar results, including a later success after a failure, are not requests for help", (t) => {
  const { push, read } = inbox(t);
  for (const verdict of ["ok", "running", "progress", undefined] as const) {
    push(String(verdict), "failed");
    push(String(verdict), verdict);
  }
  push("silent", "failed", { triageTier: 0 });
  assert.deepEqual(read().items, []);
  assert.equal(read().nowCount + read().todayCount, 0);
});

test("a decision or exception stays visible until acknowledged, without resurrecting prior runs", (t) => {
  const { push, read } = inbox(t);
  for (const verdict of ["decide", "failed", "paused", "stopped"] as const) {
    push(verdict, "failed");
    const latest = push(verdict, verdict);
    const { items, nowCount, todayCount } = read();
    assert.equal(items.length, 1);
    assert.equal(items[0]?.itemId, latest.id);
    assert.equal(items[0]?.source, "schedule");
    assert.equal(nowCount, Number(verdict === "decide"));
    assert.equal(todayCount, 1 - nowCount);
    if (verdict === "decide") latest.acknowledged = true;
    else latest.notice!.acknowledged = true;
    assert.deepEqual(read().items, []);
  }
  push("legacy", undefined, { urgent: true });
  assert.equal(read().nowCount, 1);
});
