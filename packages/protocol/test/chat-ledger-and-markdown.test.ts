import test from "node:test";
import assert from "node:assert/strict";
import {
  createChatLedger, createFetchTicket, addTombstone, markLiveWrite, resolveMessageSendKey,
  buildUniqueRowKeys, decideSnapshotApplication, reconcileThreadSnapshot, findIllegitimatelyLostMessages,
  dedupeAdjacentAssistantEvents, isResetSyncReason, closeStreamingMarkdown, type LedgerMessage,
} from "../src/index.ts";

type Row = LedgerMessage & { text: string };
const row = (id: string, text = id): Row => ({ id, text });
const tick = 1; // One logical clock tick; writes before and after a read intentionally tie.

test("snapshot resynchronization fences thread rotation, out-of-order reads, deletes and concurrent writes", () => {
  const ledger = createChatLedger();
  const current = ["older", "live", "never-seen", "deleted"].map(id => row(id));
  markLiveWrite(ledger, "older", tick);
  const obsolete = createFetchTicket(ledger, tick);
  const request = createFetchTicket(ledger, tick);
  markLiveWrite(ledger, "live", tick);
  addTombstone(ledger, "deleted");
  assert.equal(decideSnapshotApplication(ledger, obsolete), "cache-metadata");
  assert.equal(decideSnapshotApplication(createChatLedger(), request), "block");
  assert.equal(decideSnapshotApplication(ledger, { ...request }), "block");
  assert.deepEqual(reconcileThreadSnapshot(ledger, obsolete, current, [row("late")]), current.slice(0, -1));
  const snapshot = [row("deleted"), row("incoming"), row("live", "stale")];
  const merged = reconcileThreadSnapshot(ledger, request, current, snapshot);
  assert.deepEqual(merged, [row("incoming"), row("live"), row("never-seen")]);
  assert.equal(decideSnapshotApplication(ledger, request), "block");
  assert.deepEqual(findIllegitimatelyLostMessages(ledger, request, current, merged), []);
  assert.deepEqual(findIllegitimatelyLostMessages(ledger, request, current, []), current.slice(1, -1));
});

test("acknowledgement cannot change a row key, regress a draft, or resurrect either deleted identity", () => {
  const ledger = createChatLedger();
  const sent = row("client");
  const request = createFetchTicket(ledger, tick);
  markLiveWrite(ledger, sent, tick);
  const ack = { ...row("server", "old"), optimisticId: sent.id };
  const next = reconcileThreadSnapshot(ledger, request, [sent], [ack]);
  assert.equal(next[0]?.id, ack.id);
  assert.equal(next[0]?.text, sent.text);
  assert.deepEqual(buildUniqueRowKeys(next), buildUniqueRowKeys([sent]));
  const persisted = reconcileThreadSnapshot(ledger, createFetchTicket(ledger), next, [row("server")]);
  assert.equal(resolveMessageSendKey(persisted[0]!), sent.id);
  addTombstone(ledger, sent.id);
  assert.deepEqual(reconcileThreadSnapshot(ledger, createFetchTicket(ledger), persisted, [row("server"), sent]), []);
});

test("all orders of row identity collisions stay unique and the first send keeps its key", () => {
  const alphabet = ["x", "x#1", "x#2", "x#1#1", "__proto__", "中文"];
  for (const a of alphabet) for (const b of alphabet) for (const c of alphabet) {
    const rows = [row(a), row(b), row(c), row(a), { ...row("ack"), optimisticId: b }, row(c)];
    const keys = buildUniqueRowKeys(rows);
    assert.equal(keys[0], a);
    assert.equal(new Set(keys).size, rows.length);
    assert.deepEqual(keys, buildUniqueRowKeys(rows));
  }
});

test("only full snapshots may remove covered rows; even a reversed wall clock never loses later live writes", () => {
  for (const partial of [true, false]) for (const changed of [true, false]) {
    const ledger = createChatLedger();
    const m = row("live");
    markLiveWrite(ledger, m, tick);
    const request = createFetchTicket(ledger, tick);
    if (changed) markLiveWrite(ledger, m, tick - 1);
    assert.deepEqual(reconcileThreadSnapshot(ledger, request, [m], [], { partial }), partial || changed ? [m] : []);
  }
});

test("adjacent partial -> final ignores transport ids and elapsed time but respects causal barriers", () => {
  const a = { id: "stream", session: "parent", kind: "assistant_message", text: "hello", partial: true, ts: tick };
  const b = { ...a, id: "history", text: "hello world", partial: false, ts: Number.MAX_SAFE_INTEGER };
  assert.deepEqual(dedupeAdjacentAssistantEvents([a, b, a]), [b]);
  for (const other of [{ ...b, session: "child" }, { ...b, text: "another" }, { ...b, turnId: "next" }, { ...b, kind: "user_message" }]) {
    assert.deepEqual(dedupeAdjacentAssistantEvents([a, other]), [a, other]);
  }
  const repeated = { ...b, id: "next" };
  assert.deepEqual(dedupeAdjacentAssistantEvents([b, repeated]), [b, repeated]);
  for (const reason of ["reset", "clear"]) assert.equal(isResetSyncReason(reason), true);
  for (const reason of ["rotate", "sync", null, "unclear"]) assert.equal(isResetSyncReason(reason), false);
});

test("streaming renderer closes only unfinished markup; code, escaped tokens and prior paragraphs are immutable", () => {
  const cases = [
    ["```ts\nconst v = '**';", "```ts\nconst v = '**';\n```"],
    ["````\n```\n", "````\n```\n````"],
    ["~~~text\r\n[**](\r\n", "~~~text\r\n[**](\r\n~~~"],
    ["[方案](https://pocket.example.com/more(", "方案"],
    ["文字 ![说明](file", "文字 说明"],
    ["**粗体 [说明](url", "**粗体 说明**"],
    ["**first\n\n*second", "**first\n\n*second*"],
    ["~~再来 `code", "~~再来 `code`~~"],
    ["**outer *inner", "**outer *inner***"],
  ];
  for (const [input, expected] of cases) assert.equal(closeStreamingMarkdown(input!), expected, input);
  for (const text of ["", "```md\n**[a](url\n```", "`[t](not-a-link`", "\\*esc", "* 列表", "x * y", "[text](path(foo))", "**done**", "``x`y``"]) {
    assert.equal(closeStreamingMarkdown(text), text);
  }
});
