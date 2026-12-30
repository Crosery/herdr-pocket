import assert from "node:assert/strict";
import test from "node:test";
import { buildAgentSearchTarget, resolveAgentSearchRange, type ConvEvent } from "@herdr-pocket/protocol";
import { searchCachedConversations } from "../src/shell/fuzzySearch.ts";
import { consumePendingChatJump, setPendingChatJump } from "../src/lib/paneFind.ts";
import { resolveChatFind, type ChatFindTarget } from "../src/lib/chatFindTarget.ts";
import { searchChatEvents } from "../src/lib/chatSearch.ts";

const agent = { key: "home/b", sessionKey: "s2", deviceId: "home", harness: "codex" };
const ev = (id: string, text: string): ConvEvent => ({ id, kind: "user_message", text, ts: 1 });
const transcript = [ev("old", "  \n 地点 一 testing 记录 arr[0]"), ev("new", "地点 二 hello brave world")];
function cached(query: string) {
  return searchCachedConversations(query, [{
    ...agent, agentKey: agent.key, title: "demo", events: transcript, deviceLabel: "home",
  }]);
}

test("desktop/cache → literal target handles host filters, non-adjacent tokens and regex punctuation", () => {
  for (const q of ["host:home 地点", "hello world", "arr[", "test"]) {
    const hit = cached(q)[0]!;
    const target = buildAgentSearchTarget(hit)!;
    setPendingChatJump(agent.key, target);
    const received = consumePendingChatJump(agent.key)!;
    assert.deepEqual(received, target);
    const current = resolveChatFind(transcript, received.query, {}, received, agent);
    assert.equal(current.matches[current.index]?.eventId, hit.eventId, q);
    assert.equal(current.error, undefined);
    assert.equal(consumePendingChatJump(agent.key), null);
  }
});

test("older hit is never substituted by a loaded similar item; wrong owner and exhausted history fail closed", () => {
  const target = buildAgentSearchTarget(cached("地点").find((h) => h.eventId === "old")!)!;
  const loading = resolveChatFind(transcript.slice(1), target.query, {}, target, agent);
  assert.equal(loading.index, -1);
  assert.ok(loading.needsOlder);
  assert.equal(loading.matches.length, 0);
  assert.equal(resolveChatFind(transcript, target.query, {}, target, agent).index, 0);
  for (const mismatch of [{ sessionKey: "s3" }, { deviceId: "other" }, { key: "home/a" }]) {
    const stale = resolveChatFind(transcript, target.query, {}, target, { ...agent, ...mismatch });
    assert.equal(stale.index, -1);
    assert.ok(stale.error);
    assert.equal(stale.needsOlder, false);
  }
  assert.equal(buildAgentSearchTarget({ ...cached("地点")[0]!, eventId: undefined }), undefined);
});

test("same message, different ranges survive prepends, stream and cap without jumping to a namesake", () => {
  const text = "地点\n" + "0123\n".repeat(80) + "地点";
  const current = ev("ev3", text);
  const selection: ChatFindTarget = { ...searchChatEvents([current], "地点").matches[1]!, agentKey: agent.key, sessionKey: agent.sessionKey };
  const older = Array.from({ length: 2400 }, (_, i) => ev("ev" + (i + 5), "地点"));
  for (const history of [[], older.slice(0, 1), older]) {
    const result = resolveChatFind([...history, current, ev("ev4", "地点")], "地点", {}, selection, agent);
    const match = result.matches[result.index]!;
    assert.equal(match.eventId, "ev3");
    assert.equal(match.start, 403);
    assert.equal(match.end, 405);
    assert.ok(result.matches.length <= 2000);
  }
  const lost = resolveChatFind([ev("ev3", "地点")], "地点", {}, selection, agent);
  assert.equal(lost.index, -1);
  assert.ok(lost.error);
});

test("normalized snippet offset maps through whitespace and surrogate pairs, stale range cannot drift", () => {
  const hit = { ...cached("地点")[0]!, snippet: "…😃 地点 地点", snippetPositions: [7, 8], snippetOrigin: 2 };
  const target = buildAgentSearchTarget(hit)!;
  assert.deepEqual(resolveAgentSearchRange("   ab 😃 \n地点  地点", target), { start: 14, end: 16 });
  assert.equal(resolveAgentSearchRange("   ab 😃 \n地点  别处", target), undefined);
});

test("paging to a missing hit inspects IDs only and stepping reuses one immutable full-query scan", async () => {
  const { createChatFindScan } = await import("../src/lib/chatFindTarget.ts");
  const target = buildAgentSearchTarget(cached("地点").find((h) => h.eventId === "old")!)!;
  let reads = 0;
  const bodies = Array.from({ length: 1000 }, (_, i) => ({
    ...ev("r" + i, ""), get text() { reads++; return "地点"; },
  }) as ConvEvent);
  for (let i = 0; i < 64; i++) {
    assert.equal(resolveChatFind(bodies, "地点", {}, target, agent).needsOlder, true);
  }
  assert.equal(reads, 0);
  const scan = createChatFindScan(bodies, "地点", {});
  const found = resolveChatFind(bodies, "地点", {}, undefined, agent, scan);
  const base = reads;
  for (const match of found.matches.slice(0, 120)) {
    const selected = resolveChatFind(bodies, "地点", {}, { ...match, agentKey: agent.key }, agent, scan);
    assert.equal(selected.matches[selected.index]?.id, match.id);
  }
  assert.ok(reads - base <= 240);
});
