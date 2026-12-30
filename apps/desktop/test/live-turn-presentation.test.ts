import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantItem, ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, type ChatRow, type ToolStep } from "../src/lib/chatFold.ts";
import { classifyToolStepAction, classifyTraceEntry } from "../src/lib/compactTraceMode.ts";
import { resolveAssistantTurn, resolveTimelineTurn } from "../src/lib/liveTurnPresentation.ts";

const session = "conversation";
const oldStatus = Date.UTC(2026, 0, 1);
const minute = 60_000;
// Reproduction: the worker has been busy for 1h11m, the current request for only 21s.
const now = oldStatus + 71 * minute;
const requested = now - 21_000;
const prompt: ConvEvent = { id: "question", kind: "user_message", session, text: "查看任务", ts: requested };
const calls: ConvEvent[] = ["status", "list"].flatMap((action, i) => {
  const tool = { session, name: "manage_task", call_id: action, ts: requested + i + 1 };
  return [
    { ...tool, id: action, kind: "tool_call", input: { Action: JSON.stringify(action), TaskId: JSON.stringify("task") } },
    { ...tool, id: action + "-result", kind: "tool_result", output: "ok", is_error: false },
  ];
});
const card: ChatRow = { id: "status-card", kind: "command_result", command: "/status", text: "ok", isError: false, ts: now };
const reply: ChatRow = { id: "output", kind: "assistant", text: "已检查", partial: true, ts: now };
const end: ChatRow = { id: "finished", kind: "turn_end", ts: now };
const clock = { statusSince: oldStatus };

test("one owner across compact tool gaps, pending thoughts, command cards, text and settled boundaries", () => {
  const old: ChatRow = { id: "old", kind: "thinking", text: "旧回合", streaming: true, ts: oldStatus };
  for (const events of [
    [prompt, ...calls.slice(0, -1)],
    [prompt, ...calls],
    [prompt, ...calls, { id: "thought", session, kind: "reasoning", ts: now, text: "对比结果" } as ConvEvent],
  ]) {
    const rows = [old, ...foldConvEvents(events, "compact")];
    const group = rows.at(-1)!;
    assert.equal(group.kind, "activity_group");
    assert.equal(resolveTimelineTurn([...rows, card], clock).owner, group);
    assert.equal(resolveTimelineTurn([...rows, card], clock).startedAt, requested);
    assert.equal(resolveTimelineTurn([...rows, reply, card], clock).owner, reply);
    assert.equal(resolveTimelineTurn([...rows, { ...reply, partial: false }], clock).owner, null);
    assert.deepEqual(resolveTimelineTurn([...rows, end, card], clock), { owner: null, startedAt: null });
    assert.deepEqual(resolveTimelineTurn([...rows, end, ...foldConvEvents([prompt])], clock), { owner: null, startedAt: requested });
  }
});

test("same worker: a turn_start without a visible row, reset, host offset and a pending local send cannot resurrect the last timer", () => {
  const old: ChatRow = { ...reply, ts: oldStatus };
  const start: ConvEvent = { id: "start", session, ts: requested, kind: "turn_start" };
  const offset = minute;
  const outgoing = { ts: requested, baselineRowIds: [old.id] };
  assert.deepEqual(resolveTimelineTurn([old], { ...clock, outgoing }), { owner: null, startedAt: requested });
  const current: ChatRow = { kind: "assistant", id: "growing", text: "新回合", ts: now };
  assert.deepEqual(resolveTimelineTurn([old, current], { ...clock, outgoing }), { owner: current, startedAt: requested });
  assert.deepEqual(resolveTimelineTurn([old], { ...clock, events: [start], hostClockOffsetMs: offset }), { owner: null, startedAt: requested + offset });
  assert.deepEqual(resolveTimelineTurn([old, { ...end, kind: "session_reset", summary: "新会话" }], clock), { owner: null, startedAt: null });
  assert.deepEqual(resolveTimelineTurn([], { ...clock, outgoing: { ts: requested }, hostClockOffsetMs: -offset }), { owner: null, startedAt: requested });
});

test("assistant latest user invalidates old streaming drafts, even when a notice follows the current stream", () => {
  const draft: AssistantItem = { id: "old", role: "assistant", text: "旧草稿", streaming: true, ts: oldStatus };
  const user: AssistantItem = { id: "question", role: "user", ts: requested, text: "查看任务" };
  const item: AssistantItem = { ...draft, id: "answer", ts: now };
  const notice: AssistantItem = { id: "note", role: "notice", ts: now, text: "已同步" };
  assert.deepEqual(resolveAssistantTurn([draft, user], true), { owner: null, standalone: true, startedAt: requested });
  for (const busy of [true, false]) {
    assert.deepEqual(resolveAssistantTurn([draft, user, item, notice], busy), { owner: item, standalone: false, startedAt: requested });
  }
  assert.equal(resolveAssistantTurn([draft, user, { ...item, streaming: false }], false).owner, null);
});

test("manage_task: only a top-level kill action cancels, including quoted JSON argument values", () => {
  // Names, previews, stdin and nested payloads may all contain a previous cancellation.
  const step: ToolStep = {
    id: "task", name: "manage_task", category: "agent", callId: "task", input: null,
    summary: 'cancel · {"Action":"kill"}', ts: requested, running: true, isError: false,
  };
  for (const [action, iconKind, verb] of [
    ["status", "inspect", "查看后台任务"], ["list", "inspect", "查看后台任务"],
    ["send_input", "input", "向后台任务输入"], ["kill", "cancel", "取消后台任务"],
    ["cancel", "tool", "管理后台任务"], ["other", "tool", "管理后台任务"],
  ]) {
    for (const key of ["action", "Action", "ACTION"]) for (const value of [action, JSON.stringify(action), String.raw`\"${action}\"`]) {
      const payload = { [key]: value, TaskId: '"kill"', stdin: '{"Action":"kill"}' };
      for (const input of [payload, JSON.stringify(payload), JSON.stringify(JSON.stringify(payload))]) {
        const tool = { ...step, input };
        assert.deepEqual(classifyToolStepAction(tool), { iconKind, verb });
        const classified = classifyTraceEntry({ kind: "tool", id: step.id, ts: step.ts, step: tool });
        assert.equal(classified.iconKind, iconKind);
        assert.equal(classified.verb, verb);
      }
    }
  }
  for (const input of [undefined, { Action: ["kill"] }, { nested: { Action: "kill" } }, "kill", '{"Action":"kill']) {
    assert.equal(classifyToolStepAction({ ...step, input }).iconKind, "tool");
  }
  assert.equal(classifyToolStepAction({ ...step, name: "cancel_task" }).iconKind, "cancel");
});
