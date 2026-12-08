import test from "node:test";
import assert from "node:assert/strict";
import { buildProcessTrees, TodoProjection } from "../src/runtime.ts";
import { HotRead } from "../src/hotRead.ts";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";

test("a cancelled cache generation cannot replace a newer read; 1024 simultaneous readers share one load", async () => {
  const cache = new HotRead<number>(5000);
  let resolve!: (n: number) => void,
    calls = 0;
  const stale = Array.from({ length: 1024 }, () =>
    cache.get("a", () => {
      calls++;
      return new Promise<number>((r) => (resolve = r));
    }),
  );
  await Promise.resolve();
  cache.drop("a");
  assert.equal(await cache.get("a", async () => 2), 2);
  resolve(1);
  assert.deepEqual(await Promise.all(stale), Array(1024).fill(1));
  assert.equal(await cache.get("a", async () => 3), 2);
  assert.equal(calls, 1);
});

test("todo replacement preserves empty lists and rejects stale events and foreign sessions", () => {
  const todo = new TodoProjection("s", "codex");
  const ev = (pos: number, plan: unknown[]): ConvEvent => ({
    kind: "tool_call",
    session: "s",
    id: String(pos),
    pos: String(pos),
    ts: pos,
    name: "functions.update_plan",
    call_id: String(pos),
    input: { plan },
  });
  todo.observe(ev(2, [{ step: "test", status: "in_progress" }]));
  todo.observe(ev(1, []));
  todo.observe({ ...ev(3, []), session: "sub" });
  assert.equal(todo.list?.summary.inProgress, 1);
  todo.observe(ev(4, []));
  assert.deepEqual(todo.list?.items, []);
});

test("process projection isolates nested roots and does not expose arguments or unowned processes", () => {
  const a = (key: string, programPid: number) => ({ key, programPid }) as Agent;
  const roots = [a("a", 3), a("b", 5)];
  const rows = new Map(
    [3, 4, 5, 6, 7, 8].map((pid) => [pid, { ppid: pid === 8 ? 1 : pid - 1, name: "node", commPath: "/bin/node" }]),
  );
  const result = buildProcessTrees(roots, rows);
  assert.deepEqual(
    result.get("a")?.map((p) => p.pid),
    [3, 4],
  );
  assert.deepEqual(
    result.get("b")?.map((p) => p.pid),
    [5, 6, 7],
  );
});

import { ObservedModels } from "../src/observedModels.ts";
test("terminal selection survives unrelated snapshot updates, not a new model or program", () => {
  const s = new ObservedModels(),
    a = { key: "k", programPid: 2, sessionKey: "s", model: "provider/a", harness: "pi" } as Agent;
  s.project(a);
  s.observe(a, { currentModel: "provider/b", currentThinking: "high" });
  assert.equal(s.project({ ...a, updatedAt: 1e15 }).model, "provider/b");
  assert.equal(s.project({ ...a, model: "provider/c" }).model, "provider/c");
  assert.equal(s.project({ ...a, programPid: 3 }).thinkingLevel, undefined);
});

import { nativeTodoEvent } from "../src/nativeTodo.ts";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
test("native markdown is session-bound and never follows a file symlink", async () => {
  const home = await mkdtemp(join(tmpdir(), "native-todo-"));
  try {
    const dir = join(home, ".gemini", "antigravity-cli", "brain", "s");
    await mkdir(dir, { recursive: true });
    const file = join(dir, "task.md");
    await writeFile(file, "- [/] check\n- [x] done");
    const ev = await nativeTodoEvent("antigravity:s", home);
    assert.ok(ev);
    const p = new TodoProjection(ev.session, "antigravity");
    p.observe(ev);
    assert.equal(p.list?.summary.completed, 1);
    await rm(file);
    await writeFile(join(home, "outside"), "- [x] foreign");
    await symlink(join(home, "outside"), file);
    assert.equal(await nativeTodoEvent("antigravity:s", home), undefined);
    assert.equal(await nativeTodoEvent("antigravity:../s", home), undefined);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

import { readOmpPlan } from "../src/nativeTodo.ts";
test("native OMP branch never adopts another branch's phase list or another session's file", async () => {
  const home = await mkdtemp(join(tmpdir(), "omp-todo-"));
  try {
    const root = join(home, ".omp", "agent", "sessions");
    await mkdir(root, { recursive: true });
    const file = join(root, "s.jsonl");
    const entry = (id: string, content: string) => ({
      id,
      type: "custom",
      customType: "user_todo_edit",
      timestamp: new Date(0).toISOString(),
      data: { phases: [{ name: "work", tasks: [{ content, status: "completed" }] }] },
    });
    await writeFile(
      file,
      [
        { type: "session", id: "s" },
        entry("a", "own"),
        entry("b", "sibling"),
        { type: "message", id: "p", parentId: "a" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const ev = await readOmpPlan("omp:s", file, home);
    assert.ok(ev);
    const p = new TodoProjection(ev.session, "omp");
    p.observe(ev);
    assert.equal(p.list?.items[0]?.content, "own");
    assert.equal(await readOmpPlan("omp:foreign", file, home), undefined);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
test("TaskCreate result ID binds the following update; markdown and JSON todo shapes normalize", () => {
  const p = new TodoProjection("s", "claude"),
    base = { session: "s", ts: 1 };
  p.observe({ ...base, kind: "tool_call", id: "1", name: "TaskCreate", input: { subject: "draft" }, call_id: "new" });
  p.observe({
    ...base,
    kind: "tool_result",
    id: "2",
    output: "Task #42 created successfully",
    call_id: "new",
    is_error: false,
  });
  p.observe({
    ...base,
    kind: "tool_call",
    id: "3",
    name: "TaskUpdate",
    input: { taskId: "42", subject: "review", status: "completed" },
    call_id: "upd",
  });
  assert.equal(p.list?.items[0]?.content, "review");
  assert.equal(p.list?.summary.completed, 1);
  for (const todos of ['[{"content":"check","status":"completed"}]', "- [x] check"]) {
    p.observe({ ...base, kind: "tool_call", id: todos, name: "update_todo_list", input: { todos }, call_id: "list" });
    assert.equal(p.list?.items[0]?.content, "check");
    assert.equal(p.list?.summary.completed, 1);
  }
});

import { RuntimeSnapshotBudget } from "../src/runtime.ts";
test("a fleet cannot overflow runtime snapshot budget; elapsed-only ticks do not force publication", () => {
  const budget = new RuntimeSnapshotBudget();
  const agents = () => Array.from({ length: 2000 }, (_, i) => ({ key: "a" + i }) as Agent);
  const view = (age: number) => () => ({
    processes: [{ pid: 3, ppid: 1, name: "node", command: "node", elapsedSec: age }],
  });
  const first = agents(),
    second = agents();
  budget.apply(first, view(0), 1024);
  budget.apply(second, view(1), 1024);
  assert.ok(first.some((a) => a.runtime));
  assert.ok(first.some((a) => a.runtimeRevision && !a.runtime));
  assert.deepEqual(first, second);
  assert.ok(first.reduce((n, a) => n + (a.runtime ? JSON.stringify(a.runtime).length : 0), 0) <= 1024);
});

test("an in-flight footer read cannot reverse a newer observation or model-switch request", () => {
  const agent = { key: "a", programPid: 10, harness: "pi", model: "a" } as Agent;
  const state = new ObservedModels();
  state.project(agent);
  const before = state.version(agent);
  state.observe(agent, { currentModel: "b" });
  assert.equal(state.observe(agent, { currentModel: "a" }, before), false);
  const beforeSwitch = state.version(agent);
  state.invalidate(agent);
  assert.equal(state.observe(agent, { currentModel: "old" }, beforeSwitch), false);
  assert.equal(state.project(agent).model, "b");
});
