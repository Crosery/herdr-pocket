import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, mergeConvEvents, type ChatRow } from "../src/lib/chatFold.ts";
import {
  filterTerminalQueuedItems,
  interleaveOptimisticSends,
  reconcileOutgoingSends,
  type OutgoingSendLike,
} from "../src/lib/chatQueueLogic.ts";

const BODY = [
  "可以的，这个方案没问题，请基于我们目前已经存在的服务继续梳理",
  "",
  "依赖外部的接口有哪些请盘清楚",
  "",
  "然后说明 RSS 来源的信息是怎么进入消息队列的，过滤具体怎么走",
  "还有工具包、好友记录、记忆和任务模块",
].join("\n");

const wrapped = (body: string, prefix = "draft") =>
  `${prefix ? `${prefix}\n\n` : ""}<pasted_content id="3ffa">\n${body}\n</pasted_content id="3ffa">`;

const SESSION = "claude:s1";
const user = (id: string, ts: number, text: string): ConvEvent => ({ id, session: SESSION, ts, kind: "user_message", text });
const reply = (id: string, ts: number, text: string): ConvEvent => ({ id, session: SESSION, ts, kind: "assistant_message", text });
const send = (id: string, ts: number, text: string, state: OutgoingSendLike["state"] = "sent"): OutgoingSendLike => ({
  id,
  text,
  attachedCount: 0,
  ts,
  state,
});
const users = (rows: ChatRow[]) => rows.filter((r): r is Extract<ChatRow, { kind: "user" }> => r.kind === "user");

test("pasted_content: user bubble shows the words without paste tags, keeps the raw copy for matching", () => {
  const rows = foldConvEvents([user("u1", 100_000, wrapped(BODY))]);
  const [row] = users(rows);
  assert.ok(row);
  assert.equal(row.text.includes("pasted_content"), false);
  assert.equal(row.text, `draft\n\n${BODY}`);
  assert.equal(row.matchText, wrapped(BODY));
  // Ordinary messages carry no extra field.
  const [plain] = users(foldConvEvents([user("u2", 100_000, "普通消息")]));
  assert.equal(plain?.matchText, undefined);
});

test("pasted_content: optimistic bubble reconciles with the wrapped echo behind stray keys (image-2 case)", () => {
  const rows = foldConvEvents([reply("a0", 90_000, "上一轮的回答"), user("u1", 101_000, wrapped(BODY))]);
  for (const state of ["sending", "sent", "queued_terminal"] as const) {
    const r = reconcileOutgoingSends([send("s1", 100_000, BODY, state)], rows, "working", 111_000);
    assert.deepEqual(r.matchedIds, ["s1"], state);
    assert.equal(r.unmatched.length, 0, state);
    const timeline = interleaveOptimisticSends(rows, r.unmatched);
    assert.equal(timeline.filter((t) => t.kind === "outgoing" || (t.kind === "row" && t.row.kind === "user")).length, 1, state);
  }
  // A short single-line send (no length-based fuzzy fallback can rescue it).
  const shortRows = foldConvEvents([user("u9", 101_000, wrapped("好"))]);
  assert.deepEqual(reconcileOutgoingSends([send("s9", 100_000, "好")], shortRows, "working", 102_000).matchedIds, ["s9"]);
});

test("pasted_content: the same text sent twice as two turns keeps two bubbles", () => {
  const short = "继续";
  const first = foldConvEvents([user("u1", 100_000, wrapped(short, ""))]);
  // Second send is still in flight: its echo has not arrived, so its bubble must stay.
  const r1 = reconcileOutgoingSends([send("s1", 100_000, short), send("s2", 160_000, short)], [...first, ...foldConvEvents([reply("a1", 120_000, "好的")])], "working", 161_000);
  assert.deepEqual(r1.matchedIds, ["s1"]);
  assert.deepEqual(r1.unmatched.map((s) => s.id), ["s2"]);

  // Both echoes arrived (one with stray keys, one without): each send claims its own row.
  const both = foldConvEvents([
    user("u1", 100_500, wrapped(short, "")),
    reply("a1", 120_000, "好的"),
    user("u2", 160_500, wrapped(short, "draft")),
  ]);
  assert.equal(users(both).length, 2);
  const r2 = reconcileOutgoingSends([send("s1", 100_000, short), send("s2", 160_000, short)], both, "working", 161_000);
  assert.deepEqual(r2.matchedIds.sort(), ["s1", "s2"]);
  assert.equal(r2.unmatched.length, 0);

  // Two separate persisted turns with identical words fold into two rows.
  const twice = foldConvEvents([
    user("u1", 100_000, wrapped(BODY, "")),
    reply("a1", 110_000, "收到"),
    user("u2", 200_000, wrapped(BODY, "")),
  ]);
  assert.equal(users(twice).length, 2);
});

test("pasted_content: a different message never claims the optimistic bubble", () => {
  const rows = foldConvEvents([user("u1", 101_000, wrapped("不是这条"))]);
  const r = reconcileOutgoingSends([send("s1", 100_000, BODY)], rows, "working", 102_000);
  assert.deepEqual(r.matchedIds, []);
  assert.deepEqual(r.unmatched.map((s) => s.id), ["s1"]);
});

test("pasted_content: page and live stream copies of one turn merge into one bubble", () => {
  const live = user("u1", 101_000, wrapped(BODY));
  const page = { ...live, pos: "4096" };
  let events = mergeConvEvents([], [live]);
  events = mergeConvEvents(events, [page]);
  events = mergeConvEvents(events, [live, reply("a1", 105_000, "好的")]);
  assert.equal(users(foldConvEvents(events)).length, 1);
});

test("pasted_content: terminal queue preview of a wrapped echo is not shown again", () => {
  const rows = foldConvEvents([user("u1", 101_000, wrapped(BODY))]);
  assert.deepEqual(filterTerminalQueuedItems([BODY], [], [], undefined, rows), []);
});
