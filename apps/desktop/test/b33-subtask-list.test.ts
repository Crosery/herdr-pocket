import assert from "node:assert/strict";
import { test } from "node:test";
import { SUBAGENT_STATUS, type SubSession } from "@herdr-pocket/protocol";
import { toolInputSummary } from "../src/lib/chatFold.ts";
import { statusText, subLabel, subtaskSummary, uniqueSubtasks } from "../src/lib/subtaskPresentation.ts";

function child(title: string, changes: Partial<SubSession> = {}): SubSession {
  return { title, key: title, parent: "root", harness: "swarm", status: "working", updatedAt: 0, children: 0, ...changes };
}

test("assignment wrappers must not become a headline or expose a working directory", () => {
  for (const id of ["build-sdk", "fix.layout", "验收"]) {
    const assignment = 'You are `' + id + '` working on `/workspace/demo`';
    for (const value of [assignment, JSON.stringify(assignment), '"' + assignment]) {
      assert.equal(subLabel(child(value)), id);
      assert.equal(subLabel(child("worker", { preview: value })), id);
      assert.equal(subLabel(child("校验类型定义", { preview: value })), "校验类型定义");
      const input = { action: JSON.stringify("add"), brief: value };
      const before = JSON.stringify(input);
      assert.equal(toolInputSummary(input), "创建 · " + id);
      assert.equal(toolInputSummary(before), "创建 · " + id);
      assert.equal(JSON.stringify(input), before);
    }
  }
  assert.equal(subLabel(child("worker", { preview: "核对总数" })), "核对总数");
  assert.equal(subLabel(child("worker", { swarmRosterName: "release" })), "release");
});

test("the trace describes the actual operation and keeps structured content in the detail", () => {
  assert.equal(toolInputSummary({ action: '"kill"', name: '"build-sdk"' }), "停止 · build-sdk");
  assert.equal(toolInputSummary({ since: "cursor" }), "查看增量");
  assert.equal(toolInputSummary({ command: '"pnpm test"' }), "pnpm test");
  assert.equal(toolInputSummary({ text: '"@review 检查进度"' }), "发给 review");
  assert.equal(toolInputSummary({ options: { private: "not a summary" } }), "");
  assert.equal(toolInputSummary({ file_path: "/workspace/demo/readme.md" }), "demo/readme.md");
});

test("replayed subtask updates never double count or turn idle, blocked or failed states into completion", () => {
  const states = Object.keys(SUBAGENT_STATUS) as SubSession["status"][];
  const sessions = states.map((status, i) => child("same title", { status, key: String(i), updatedAt: i + 1 }));
  for (const [index, entry] of sessions.entries()) {
    const stale = { ...entry, status: "done" as const, updatedAt: entry.updatedAt - 1 };
    const group = uniqueSubtasks([...sessions, stale]);
    assert.deepEqual(group, sessions);
    assert.equal(group[index], entry);
    const summary = subtaskSummary(group);
    assert.equal(summary.length, states.length);
    assert.equal(summary[0]?.state, "failed");
    assert.ok(summary.every(s => s.count === 1 && (s.state === "done") === (s.label === statusText("done"))));
  }
});
